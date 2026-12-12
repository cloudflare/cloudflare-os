import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint, restore } from "cloudflare:workers";
import { GmailForwardSnapshotStore } from "../../src/gmail-state";
import { GmailGatekeeperImpl, type GmailGatekeeperImplProps } from "../../src/gmail";
import { GoogleChatGatekeeperImpl as BaseChatGatekeeperImpl, type GoogleChatGatekeeperImplProps } from "../../src/chat";
import { GoogleTasksGatekeeperImpl, type GoogleTasksGatekeeperImplProps } from "../../src/tasks";
import type { GoogleTaskList } from "../../src/task-list-types";
import type { GoogleTasksSession } from "../../src/tasks-types";
import {
  BigQueryGatekeeperImpl, GatekeeperUserImpl, GoogleCalendarGatekeeperImpl, GoogleDocGatekeeperImpl,
  GoogleDriveGatekeeperImpl, GoogleSheetsGatekeeperImpl, GoogleSlidesGatekeeperImpl, GoogleVerifier,
  UserAccount as GoogleUserAccount, type BigQueryGatekeeperImplProps,
  type GoogleCalendarGatekeeperImplProps, type GoogleDriveGatekeeperImplProps, type HookDriverRef,
} from "../../src/google";
import type { GoogleDocGatekeeperImplProps } from "../../src/docs";
import type { BigQuerySession } from "../../src/bigquery-types";
import type { GoogleDocSession } from "../../src/docs-types";
import type { GoogleDriveSession } from "../../src/drive-types";
import type { GoogleSheetsGatekeeperImplProps } from "../../src/sheets";
import type { GoogleSpreadsheetSession } from "../../src/sheets-types";
import type { GoogleSlidesGatekeeperImplProps } from "../../src/slides";
import type { GooglePresentationSession } from "../../src/slides-types";
import type {
  ActionDescription, ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, GitCache,
  HookController, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {TestGitCache} from "../test-git-cache";
import type {
  GmailAttachmentEntry, GmailAttachmentInput, GmailComposeOptions, GmailDraftAttachment, GmailDraftAttachmentEntry,
  GmailDraftInput, GmailDraftPatch, GmailMessage, GmailMessageEntry,
  GmailMessageInfo, GmailPdfText, GmailReplyOptions, GmailScopedSession, GmailSession, GmailThread,
} from "../../src/types";
import type { GoogleCalendarSession } from "../../src/calendar-types";
import type {
  ChatListMessagesOptions, ChatMessageInfo, ChatNewMessageEntry, ChatPostOptions, ChatSession, ChatSpace,
  ChatSubscribeOptions, ChatThread,
} from "../../src/chat-types";
import type { ChatMessageRaw } from "../../src/chat-api";
import { ChatHookDriver as GoogleChatHookDriver, type ChatHookParams } from "../../src/chat-hooks";
import {
  GmailHookDriver as GoogleGmailHookDriver, type GmailHookParams, type GmailScreenedHookDelivery,
} from "../../src/gmail-hooks";

export { default } from "../../src/google";
export { ChatHookController } from "../../src/chat-hooks";
export { GmailHookController } from "../../src/gmail-hooks";
// The PDF renderer's entrypoint, which the pool binds as a deployment binds the renderer Worker.
export { PdfRenderer } from "@gadgets/pdf-renderer";
export {
  BigQueryGatekeeperImpl, GatekeeperUserImpl, GmailGatekeeperImpl, GoogleCalendarGatekeeperImpl,
  GoogleDocGatekeeperImpl, GoogleDriveGatekeeperImpl,
  GoogleSheetsGatekeeperImpl, GoogleSlidesGatekeeperImpl, GoogleTasksGatekeeperImpl, GoogleVerifier,
};

/** A Google Drive, Docs, Sheets or Slides binding: which gatekeeper, and its props. */
export type WorkspaceBinding =
  | { kind: "doc"; props: GoogleDocGatekeeperImplProps }
  | { kind: "sheets"; props: GoogleSheetsGatekeeperImplProps }
  | { kind: "slides"; props: GoogleSlidesGatekeeperImplProps }
  | { kind: "drive"; props: GoogleDriveGatekeeperImplProps };

const UNREACHABLE = "The test hook driver can't be reached.";

/**
 * The mailbox's driver, whose forgetAccount() fails while its storage has `test:unreachable`, as
 * when a disconnect can't reach it.
 */
export class GmailHookDriver extends GoogleGmailHookDriver {
  override async forgetAccount(userObjectId: string): Promise<void> {
    if (this.ctx.storage.kv.get("test:unreachable")) throw new Error(UNREACHABLE);
    await super.forgetAccount(userObjectId);
  }
}

/**
 * The space's driver, unreachable as GmailHookDriver above is, and counting the Chat app's
 * messages it is handling, so that a test can act once one waits on another's check. With its
 * storage's `test:manualSweepAbort`, a sweep waits until abortSweep() rather than for its budget;
 * with `test:manualProbeAbort`, an owner check waits until abortOwnerProbe().
 */
export class ChatHookDriver extends GoogleChatHookDriver {
  appMessagesIngesting = 0;
  #sweepBudget: AbortController | undefined;
  #probeBudget: { controller: AbortController; done: Promise<void> } | undefined;

  protected override sweepBudget(): { signal: AbortSignal; dispose(): void } {
    if (!this.ctx.storage.kv.get("test:manualSweepAbort")) return super.sweepBudget();
    const budget = new AbortController();
    this.#sweepBudget = budget;
    return {
      signal: budget.signal,
      dispose: () => {
        if (this.#sweepBudget === budget) this.#sweepBudget = undefined;
      },
    };
  }

  /** Abort the sweep running under `test:manualSweepAbort`, as its budget would. */
  abortSweep(): void {
    this.#sweepBudget?.abort(new Error("The Chat app's notes took too long to write."));
  }

  /** Whether a sweep under `test:manualSweepAbort` is running and not yet aborted. */
  sweepWaiting(): boolean {
    return this.#sweepBudget !== undefined && !this.#sweepBudget.signal.aborted;
  }

  protected override ownerProbeBudget(): { signal: AbortSignal; dispose(): void } {
    if (!this.ctx.storage.kv.get("test:manualProbeAbort")) return super.ownerProbeBudget();
    const controller = new AbortController();
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const entry = { controller, done };
    this.#probeBudget = entry;
    return {
      signal: controller.signal,
      dispose: () => {
        if (this.#probeBudget === entry) this.#probeBudget = undefined;
        resolve();
      },
    };
  }

  /** Abort the owner check running under `test:manualProbeAbort`, as its deadline would. */
  abortOwnerProbe(): void {
    this.#probeBudget?.controller.abort(new DOMException("Chat membership check timed out.", "TimeoutError"));
  }

  /** Wait for an owner check running under `test:manualProbeAbort` to finish and clean up. */
  async waitOwnerProbe(): Promise<void> {
    await this.#probeBudget?.done;
  }

  override async forgetAccount(userObjectId: string): Promise<void> {
    if (this.ctx.storage.kv.get("test:unreachable")) throw new Error(UNREACHABLE);
    await super.forgetAccount(userObjectId);
  }

  override async ingestAppMessage(event: Parameters<GoogleChatHookDriver["ingestAppMessage"]>[0]): Promise<void> {
    // Counted in the same turn as it starts, which runs to its first wait.
    this.appMessagesIngesting++;
    try {
      await super.ingestAppMessage(event);
    } finally {
      this.appMessagesIngesting--;
    }
  }
}

/**
 * The account, with trackHookDriver() held while its storage has `test:holdTracking`, so that a
 * test can act while an enable waits on it, `test:trackingHeld` saying one is waiting;
 * getGrantedResourceUrlPatterns() so with `test:holdGrants` (a number lets that many calls pass
 * first) and `test:grantsHeld`; isGrantRevoked() and getCredentialsId() so, once they have their
 * answer, with `test:holdRevoked` and `test:revokedHeld`, and `test:holdCredentials` and
 * `test:credentialsHeld`; and getGrantedAccountSubject() waiting `test:subjectTimeoutMs` for
 * Google, when set.
 */
export class UserAccount extends GoogleUserAccount {
  override async trackHookDriver(driver: HookDriverRef): Promise<boolean> {
    await this.#whileHeld("test:holdTracking", "test:trackingHeld");
    return await super.trackHookDriver(driver);
  }

  override async getGrantedResourceUrlPatterns(): Promise<string[]> {
    await this.#whileHeld("test:holdGrants", "test:grantsHeld");
    return await super.getGrantedResourceUrlPatterns();
  }

  override async getCredentialsId(): Promise<string | undefined> {
    const credentialsId = await super.getCredentialsId();
    await this.#whileHeld("test:holdCredentials", "test:credentialsHeld");
    return credentialsId;
  }

  override async isGrantRevoked(): Promise<boolean> {
    const revoked = await super.isGrantRevoked();
    await this.#whileHeld("test:holdRevoked", "test:revokedHeld");
    return revoked;
  }

  protected override accountSubjectTimeoutMs(): number {
    return this.ctx.storage.kv.get<number>("test:subjectTimeoutMs") ?? super.accountSubjectTimeoutMs();
  }

  async #whileHeld(hold: string, held: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    const value = kv.get<boolean | number>(hold);
    if (!value) return;
    if (typeof value === "number") {
      kv.put(hold, value - 1 || true);
      return;
    }
    kv.put(held, true);
    while (kv.get(hold)) await scheduler.wait(1);
    kv.delete(held);
  }
}

/** The Chat gatekeeper, waiting `test:profileTimeoutMs` for a token's account, when set. */
export class GoogleChatGatekeeperImpl extends BaseChatGatekeeperImpl {
  protected override profileTimeoutMs(): number {
    return this.ctx.storage.kv.get<number>("test:profileTimeoutMs") ?? super.profileTimeoutMs();
  }

  testSetProfileTimeout(ms: number): void {
    this.ctx.storage.kv.put("test:profileTimeoutMs", ms);
  }
}

type StorageOperation =
  | {kind: "put"; key: string; value: unknown}
  | {kind: "delete"; key: string};

type TestGmail = GmailGatekeeperImpl & {
  applyTestStorage(operations: StorageOperation[]): void;
  readTestStorage(): Array<[string, unknown]>;
  captureTestSnapshot(bytes: Uint8Array): Promise<unknown>;
  runTestOperation(queue: unknown, operation: string, args: unknown[]): Promise<unknown>;
  testGmailDeliver(params: GmailHookParams, callback: unknown, queue: unknown, messageId: string): Promise<void>;
  testGmailScreen(messageId: string): Promise<boolean>;
  testGmailRestoreThrough(hooks: string, facet: GmailFacet): void;
};

async function withMessage<T>(
    session: GmailSession, id: string, callback: (message: GmailMessage) => Promise<T>,
): Promise<T> {
  if (/^[a-f0-9]{1,256}$/i.test(id) || /^<[^<>\s@]+@[^<>\s@]+>$/.test(id)) {
    const message = await session.getMessage(id);
    try {
      return await callback(message);
    } finally {
      disposeRpc(message);
    }
  }
  const cursor = await session.listMessages();
  try {
    const entries = await cursor.next();
    const entry = entries?.find(candidate => candidate.info.id === id);
    try {
      if (!entry) throw new Error(`Test message was not found: ${id}`);
      return await callback(entry.message);
    } finally {
      for (const candidate of entries ?? []) disposeRpc(candidate.message);
    }
  } finally {
    disposeRpc(cursor);
  }
}

function disposeRpc(value: unknown): void {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
  (value as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
}

/**
 * The PDF text of the `index`th of `entries`, unread. Every capability among them is disposed
 * as this returns, so what the text reads later it reads on its own hold of the approval queue.
 */
async function readPdfOf(entries: GmailAttachmentEntry[], index: number): Promise<GmailPdfText> {
  try {
    const entry = entries[index];
    if (!entry) throw new Error("No such attachment index.");
    return await entry.attachment.readPdf();
  } finally {
    for (const entry of entries) disposeRpc(entry.attachment);
  }
}

class TestApprovalQueue extends RpcTarget {
  #submissions: Array<{actionId: number; description: unknown}> = [];
  #observations: unknown[] = [];
  #rejection?: string;
  #pausedTitle?: string;
  #pausedSkipCount = 0;
  #paused?: Promise<void>;
  #markPaused?: () => void;
  /** Resolves with the error the paused observation then throws, if any. */
  #release?: Promise<string | undefined>;
  #releasePaused?: (error?: string) => void;
  #pausedSubmission?: Promise<void>;
  #markSubmissionPaused?: () => void;
  #releaseSubmission?: Promise<void>;
  #releasePausedSubmission?: () => void;

  #failTitle?: string;
  #activeObservers = new Set<string>();
  /** How often a stub of this queue, with every copy made of it, has been let go. */
  #disposals = 0;

  constructor(rejection?: string) {
    super();
    this.#rejection = rejection;
  }

  /** Deny the next observation whose title matches, once. */
  failNextObservation(title: string): void {
    this.#failTitle = title;
  }

  async authorizeObservation(description: unknown): Promise<void> {
    this.#observations.push(description);
    if (typeof description === "object" && description !== null && "excludeObservers" in description &&
        Array.isArray(description.excludeObservers) &&
        description.excludeObservers.some(id => this.#activeObservers.has(id))) {
      throw new Error("An active observer cannot see this observation.");
    }
    if (this.#failTitle !== undefined && typeof description === "object" && description !== null &&
        "title" in description && description.title === this.#failTitle) {
      this.#failTitle = undefined;
      throw new Error("This observation was denied by the test.");
    }
    if (this.#pausedTitle && typeof description === "object" && description !== null &&
        "title" in description && description.title === this.#pausedTitle) {
      if (this.#pausedSkipCount > 0) {
        this.#pausedSkipCount--;
      } else {
        this.#pausedTitle = undefined;
        this.#markPaused?.();
        const error = await this.#release;
        this.#paused = undefined;
        this.#markPaused = undefined;
        this.#release = undefined;
        this.#releasePaused = undefined;
        if (error !== undefined) throw new Error(error);
      }
    }
  }

  async submitAction(actionId: number, description: unknown): Promise<void> {
    this.#submissions.push({actionId, description});
    if (this.#pausedSubmission) {
      this.#markSubmissionPaused?.();
      await this.#releaseSubmission;
      this.#pausedSubmission = undefined;
      this.#markSubmissionPaused = undefined;
      this.#releaseSubmission = undefined;
      this.#releasePausedSubmission = undefined;
    }
    if (this.#rejection) throw new Error(this.#rejection);
  }

  read() {
    return {
      submissions: [...this.#submissions], observations: [...this.#observations],
      disposals: this.#disposals,
    };
  }

  async bindHook(_controller: unknown): Promise<void> {
    throw new Error("Hooks are not used by these tests.");
  }

  async getGitCache() {
    return new TestGitCache();
  }

  addObserver(id: string): void {
    this.#activeObservers.add(id);
  }

  pauseObservation(title: string, skipCount = 0): void {
    if (this.#paused) throw new Error("A test observation is already paused.");
    this.#pausedTitle = title;
    this.#pausedSkipCount = skipCount;
    this.#paused = new Promise(resolve => { this.#markPaused = resolve; });
    this.#release = new Promise(resolve => { this.#releasePaused = resolve; });
  }

  waitForPausedObservation(): Promise<void> {
    if (!this.#paused) throw new Error("No test observation is configured to pause.");
    return this.#paused;
  }

  releasePausedObservation(error?: string): void {
    if (!this.#releasePaused) throw new Error("The test observation has not paused yet.");
    this.#releasePaused(error);
  }

  pauseActionSubmission(): void {
    if (this.#pausedSubmission) throw new Error("A test action submission is already paused.");
    this.#pausedSubmission = new Promise(resolve => { this.#markSubmissionPaused = resolve; });
    this.#releaseSubmission = new Promise(resolve => { this.#releasePausedSubmission = resolve; });
  }

  waitForPausedActionSubmission(): Promise<void> {
    if (!this.#pausedSubmission) throw new Error("No test action submission is configured to pause.");
    return this.#pausedSubmission;
  }

  releasePausedActionSubmission(): void {
    if (!this.#releasePausedSubmission) throw new Error("The test action submission has not paused yet.");
    this.#releasePausedSubmission();
  }

  [Symbol.dispose](): void {
    this.#disposals++;
  }

  // The session never ends in this test.
  async requireLive(): Promise<void> {}

  async watchSession(): Promise<RpcStub<RpcTarget>> {
    return new RpcStub(new (class extends RpcTarget {})());
  }

  async getExecutionId(): Promise<string | undefined> {
    return undefined;
  }

  async getBranch(): Promise<BranchView> {
    return { branch: null };
  }

  async holdsAction(): Promise<boolean> {
    return false;
  }

  // No test here fetches through the session's caller's policy.
  async getFetcher(): Promise<Fetcher> {
    throw new Error("getFetcher() is not supported by this fake queue.");
  }
}

/** Keeps the controller a subscription binds, and the one before it, where the Overseer would store them. */
class HookBindingQueue extends TestApprovalQueue {
  constructor(private readonly storage: DurableObjectStorage) {
    super();
  }

  override async bindHook(controller: unknown, _hook?: unknown, description?: unknown): Promise<void> {
    const previous = this.storage.kv.get("hookController");
    if (previous) this.storage.kv.put("previousHookController", previous);
    this.storage.kv.put("hookController", controller);
    this.storage.kv.put("hookDescription", description);
  }
}

type HookState = {
  received: ChatMessageInfo[]; reply?: string; post?: string; failures: number; admissionFailures?: number;
  /** While set, an entry is held once received, with `holding` set meanwhile, as GmailHookState's. */
  held?: boolean; holding?: boolean;
  /** While set, a firing's start is held, with `starting` set meanwhile. */
  startHeld?: boolean; starting?: boolean;
  /** Passed with `reply` and `post`. */
  options?: ChatPostOptions;
};

/** A gadget's message hook: records each entry, optionally failing first, replying or posting. */
class RecordingHook extends RpcTarget {
  constructor(private readonly state: HookState) {
    super();
  }

  async receiveMessage(entry: ChatNewMessageEntry): Promise<void> {
    try {
      if (this.state.failures > 0) {
        this.state.failures--;
        throw new Error("The test hook failed.");
      }
      this.state.received.push(entry.info);
      if (this.state.held) {
        this.state.holding = true;
        while (this.state.held) await scheduler.wait(5);
        this.state.holding = false;
      }
      if (this.state.reply !== undefined) await entry.message.reply(this.state.reply, this.state.options);
      if (this.state.post !== undefined) await entry.conversation.post(this.state.post, this.state.options);
    } finally {
      disposeRpc(entry.message);
      disposeRpc(entry.conversation);
    }
  }
}

type GmailHookState = {
  received: GmailMessageInfo[]; reply?: string; failures: number;
  /**
   * While set, an entry is held before the hook answers it, with `holding` set meanwhile. Polled,
   * not awaited: a promise settled from the test would carry the test's I/O into this object.
   */
  held?: boolean; holding?: boolean;
};

/** A gadget's Gmail hook: records each entry, optionally failing first or replying. */
class GmailRecordingHook extends RpcTarget {
  constructor(private readonly state: GmailHookState) {
    super();
  }

  async receiveMessage(entry: GmailMessageEntry): Promise<void> {
    try {
      if (this.state.held) {
        this.state.holding = true;
        while (this.state.held) await scheduler.wait(5);
        this.state.holding = false;
      }
      if (this.state.failures > 0) {
        this.state.failures--;
        throw new Error("The test hook failed.");
      }
      this.state.received.push(entry.info);
      if (this.state.reply !== undefined) await entry.message.reply(this.state.reply);
    } finally {
      disposeRpc(entry.message);
    }
  }
}

/** A gadget's Gmail hook that reads the first attachment of the message it is given as a PDF. */
class GmailPdfReadingHook extends RpcTarget {
  constructor(private readonly read: { text?: string }) {
    super();
  }

  async receiveMessage(entry: GmailMessageEntry): Promise<void> {
    try {
      const entries = await entry.message.attachments();
      try {
        const pdf = await entries[0]!.attachment.readPdf();
        this.read.text = await new Response(pdf.text).text();
      } finally {
        for (const each of entries) disposeRpc(each.attachment);
      }
    } finally {
      disposeRpc(entry.message);
    }
  }
}

type ChatFacet = { facetName: string; id: string; props: GoogleChatGatekeeperImplProps };
type TestHookDeliveryProps = { hooks: string; facet: ChatFacet; params: ChatHookParams };
type GmailFacet = { facetName: string; id: string; props: GmailGatekeeperImplProps };
type TestGmailHookDeliveryProps = { hooks: string; facet: GmailFacet; params: GmailHookParams };

/** This worker's loopback exports, which the gatekeeper's generated `Cloudflare.Exports` omits. */
type TestExports = {
  TestHooks: DurableObjectNamespace<TestHooks>;
  TestHookInitiator(options: { props: { hooks: string } }): Fetcher<TestHookInitiator>;
  TestHookDelivery(options: { props: TestHookDeliveryProps }): Fetcher<TestHookDelivery>;
  TestGmailHookDelivery(options: { props: TestGmailHookDeliveryProps }): Fetcher<TestGmailHookDelivery>;
};

function testHooks(exports: Cloudflare.Exports, id: string) {
  const { TestHooks } = exports as unknown as TestExports;
  return TestHooks.get(TestHooks.idFromString(id));
}

/** What each `TestConnectCallback` was told of an account's credentials, by its `props.name`. */
export const connectCallbackEvents = new Map<string, string[]>();
/** The `props.name`s of `TestConnectCallback`s whose next `credentialsRestored()` fails. */
export const failingRestores = new Set<string>();
/** Likewise, whose next `credentialsExpired()` fails. */
export const failingExpiries = new Set<string>();
/** Likewise, whose `credentialsExpired()` is held, once begun, while listed here. Polled, not awaited. */
export const heldExpiries = new Set<string>();

/** Stands for the Workshop's connect callback, recording what it is told of the credentials. */
export class TestConnectCallback extends WorkerEntrypoint<Cloudflare.Env, { name: string }> {
  #record(event: string): void {
    connectCallbackEvents.set(this.ctx.props.name, [...connectCallbackEvents.get(this.ctx.props.name) ?? [], event]);
  }

  async credentialsExpired(): Promise<void> {
    if (heldExpiries.has(this.ctx.props.name)) {
      this.#record("credentialsExpired held");
      while (heldExpiries.has(this.ctx.props.name)) await scheduler.wait(1);
    }
    if (failingExpiries.delete(this.ctx.props.name)) {
      this.#record("credentialsExpired failed");
      throw new Error("The Workshop is unreachable.");
    }
    this.#record("credentialsExpired");
  }

  async credentialsRestored(): Promise<void> {
    if (failingRestores.delete(this.ctx.props.name)) {
      this.#record("credentialsRestored failed");
      throw new Error("The Workshop is unreachable.");
    }
    this.#record("credentialsRestored");
  }
}

/**
 * Stands for the Workers AI binding, which answers a `fetch`: it reads the same two words on
 * every image, and finds no text in a PDF it is asked to convert unless the PDF says what it
 * converts to, in an object `<< /FakeAiMarkdown <…> >>` that holds the Markdown's characters in
 * hexadecimal.
 */
export class FakeAi extends WorkerEntrypoint<Cloudflare.Env> {
  async fetch(request: Request): Promise<Response> {
    // The request is read whole before it is answered, as the service reads it.
    if (request.url.includes("/markdown/")) {
      const { files } = await request.json<{ files: { data: string }[] }>();
      const said = /\/FakeAiMarkdown <([0-9a-f]*)>/.exec(atob(files[0]!.data))?.[1];
      return Response.json({
        result: [{ id: "conversion-1", name: "file.pdf", mimeType: "application/pdf", format: "markdown",
          tokens: 9, data: said?.replace(/../g, code => String.fromCharCode(parseInt(code, 16)))
            ?? "# file.pdf\n## Contents\n### Page 1\n\n\n" }],
        success: true,
      });
    }
    await request.arrayBuffer();
    return new Response('data: {"response":"Harbour Ledger"}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
  }
}

/** The Overseer's HookInitiator: each firing reaches the TestHooks object that enabled the hook. */
export class TestHookInitiator extends WorkerEntrypoint<Cloudflare.Env, { hooks: string }> {
  startHook() {
    return testHooks(this.ctx.exports, this.ctx.props.hooks).startHook();
  }
}

/**
 * Stands in for the stub the facet mints with ctx.restore(), which this pool cannot do (its
 * Durable Object wrappers don't forward `[restore]`): it reaches the facet's real `[restore]`
 * target through TestHooks.
 */
export class TestHookDelivery extends WorkerEntrypoint<Cloudflare.Env, TestHookDeliveryProps> {
  deliver(callback: RpcStub<RpcTarget>, approvalQueue: RpcStub<RpcTarget>, message: ChatMessageRaw) {
    const { hooks, facet, params } = this.ctx.props;
    return testHooks(this.ctx.exports, hooks).chatDeliver(facet, params, callback, approvalQueue, message);
  }
}

/** TestHookDelivery's counterpart for a Gmail facet's `[restore]` target. */
export class TestGmailHookDelivery extends WorkerEntrypoint<Cloudflare.Env, TestGmailHookDeliveryProps> {
  deliver(callback: RpcStub<RpcTarget>, approvalQueue: RpcStub<RpcTarget>, messageId: string) {
    const { hooks, facet, params } = this.ctx.props;
    return testHooks(this.ctx.exports, hooks).gmailDeliver(facet, params, callback, approvalQueue, messageId);
  }

  screen(messageId: string) {
    return testHooks(this.ctx.exports, this.ctx.props.hooks).gmailScreen(
      this.ctx.props.facet.facetName, this.ctx.props.facet.id, this.ctx.props.facet.props, messageId);
  }
}

/** Test-only hook that creates and drives the props-bearing Gmail facet. */
export class TestHooks extends DurableObject<Cloudflare.Env> {
  #queues = new Map<string, TestApprovalQueue>();


  #gatekeeper(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
  ) {
    const exports = this.ctx.exports as unknown as {
      GmailGatekeeperImpl(options: {props: GmailGatekeeperImplProps}):
        DurableObjectClass<GmailGatekeeperImpl>;
    };
    return this.ctx.facets.get<GmailGatekeeperImpl>(facetName, () => ({
      id, class: exports.GmailGatekeeperImpl({props}),
    }));
  }

  async initialize(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
  ): Promise<void> {
    this.#gatekeeper(facetName, id, props);
  }

  async startSession(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      queueId: string, rejection?: string,
  ): Promise<void> {
    this.#queues.set(queueId, new TestApprovalQueue(rejection));
    this.#gatekeeper(facetName, id, props);
  }

  restartGatekeeper(facetName: string): void {
    this.ctx.facets.abort(facetName, new Error("test: restart"));
  }

  async applyAction(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      actionId: number,
  ): Promise<void> {
    // The overseer always passes an action-scoped git cache with the apply call, and the
    // validator (sharpened by the `Gatekeeper` interface) requires it even though Gmail's
    // `applyAction()` omits the parameter, so the test passes a stand-in the same way.
    const cache = new RpcStub(new TestGitCache());
    try {
      await this.#gatekeeper(facetName, id, props).applyAction(actionId, cache);
    } finally {
      cache[Symbol.dispose]();
    }
  }

  async getAutoApprovableActions(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
  ): Promise<ActionKind[]> {
    return this.#gatekeeper(facetName, id, props).getAutoApprovableActions();
  }

  async describe(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
  ) {
    return this.#gatekeeper(facetName, id, props).describe();
  }

  async renderActionCard(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      actionId: number, description: ActionDescription,
  ): Promise<string | null> {
    return this.#gatekeeper(facetName, id, props).renderActionCard(actionId, description);
  }

  async rejectAction(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      actionId: number,
  ): Promise<void> {
    await this.#gatekeeper(facetName, id, props).rejectAction(actionId);
  }

  async runSessionOperation(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      queueId: string, operation: string, args: unknown[],
  ): Promise<unknown> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    const queueStub = new RpcStub(queue);
    try {
      return await (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
        .runTestOperation(queueStub, operation, args);
    } finally {
      queueStub[Symbol.dispose]();
    }
  }

  /** Read the actual group's preflight description over the facet RPC. */
  async gmailDescribeAccess(facetName: string, id: string, props: GmailGatekeeperImplProps, ids: string[]) {
    return this.#gatekeeper(facetName, id, props).describeAccess(ids);
  }

  /** The facet's verifyObserverAccess(), with each observer's verifier minted for its account. */
  async gmailVerifyObserverAccess(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      observers: Array<{id: string; userObjectId: string}>, subresources: string[],
  ): Promise<{allowedObserverIds: string[]}> {
    return this.#gatekeeper(facetName, id, props).verifyObserverAccess(
      observers.map(({id: observerId, userObjectId}) => ({
        id: observerId, verifier: this.ctx.exports.GoogleVerifier({ props: { userObjectId } }),
      })),
      subresources);
  }

  /** Opens a Gmail session the way the overseer does, for a test to drive over RPC. */
  async openGmailSession(
      facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string,
  ): Promise<unknown> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    using queueStub = new RpcStub(queue);
    return await this.#gatekeeper(facetName, id, props).startSession(queueStub);
  }

  /** Delivers one message through the facet's hook target, as a firing would, returning what arrived. */
  async gmailDeliverOnce(
      facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string, messageId: string,
  ): Promise<GmailMessageInfo[]> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    const state: GmailHookState = { received: [], failures: 0 };
    using callback = new RpcStub(new GmailRecordingHook(state));
    using queueStub = new RpcStub(queue);
    await (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
      .testGmailDeliver({}, callback, queueStub, messageId);
    return state.received;
  }

  async gmailScreen(
      facetName: string, id: string, props: GmailGatekeeperImplProps, messageId: string,
  ): Promise<boolean> {
    return (this.#gatekeeper(facetName, id, props) as unknown as TestGmail).testGmailScreen(messageId);
  }

  async readQueue(queueId: string): Promise<{
    submissions: Array<{actionId: number; description: unknown}>;
    observations: unknown[];
    disposals: number;
  }> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    return queue.read();
  }

  pauseObservation(queueId: string, title: string, skipCount?: number): void {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    queue.pauseObservation(title, skipCount);
  }

  waitForPausedObservation(queueId: string): Promise<void> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    return queue.waitForPausedObservation();
  }

  releasePausedObservation(queueId: string): void {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    queue.releasePausedObservation();
  }

  pauseActionSubmission(queueId: string): void {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    queue.pauseActionSubmission();
  }

  waitForPausedActionSubmission(queueId: string): Promise<void> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    return queue.waitForPausedActionSubmission();
  }

  releasePausedActionSubmission(queueId: string): void {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    queue.releasePausedActionSubmission();
  }

  async applyStorage(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      operations: StorageOperation[],
  ): Promise<void> {
    // Awaited so a following restart cannot abort the write, and lose it, while it is in flight.
    await (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
      .applyTestStorage(operations);
  }

  async readStorage(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
  ): Promise<Array<[string, unknown]>> {
    return (this.#gatekeeper(facetName, id, props) as unknown as TestGmail).readTestStorage();
  }

  async captureForwardSnapshot(
      facetName: string, id: string, props: GmailGatekeeperImplProps, bytes: Uint8Array,
  ): Promise<unknown> {
    return (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
      .captureTestSnapshot(bytes);
  }

  // ── Google Chat ─────────────────────────────────────────────────────

  #chat(facetName: string, id: string, props: GoogleChatGatekeeperImplProps) {
    const exports = this.ctx.exports as unknown as {
      GoogleChatGatekeeperImpl(options: {props: GoogleChatGatekeeperImplProps}):
        DurableObjectClass<GoogleChatGatekeeperImpl>;
    };
    return this.ctx.facets.get<GoogleChatGatekeeperImpl>(facetName, () => ({
      id, class: exports.GoogleChatGatekeeperImpl({props}),
    }));
  }

  async chatStartSession(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, queueId: string,
      rejection?: string,
  ): Promise<void> {
    this.#queues.set(queueId, new TestApprovalQueue(rejection));
    this.#chat(facetName, id, props);
  }

  async runChatOperation(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps,
      queueId: string, operation: string, args: unknown[],
  ): Promise<unknown> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    const queueStub = new RpcStub(queue);
    try {
      return await (this.#chat(facetName, id, props) as unknown as TestChat)
        .runChatTestOperation(queueStub, operation, args);
    } finally {
      queueStub[Symbol.dispose]();
    }
  }

  async #openChat(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, queueId: string,
  ): Promise<ChatSession | ChatSpace | ChatThread> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    using queueStub = new RpcStub(queue);
    return await this.#chat(facetName, id, props).startSession(queueStub);
  }

  async openChatSession(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, queueId: string,
  ): Promise<ChatSpace> {
    return await this.#openChat(facetName, id, props, queueId) as ChatSpace;
  }

  async openChatAccountSession(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, queueId: string,
  ): Promise<ChatSession> {
    return await this.#openChat(facetName, id, props, queueId) as ChatSession;
  }

  async openChatThreadSession(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, queueId: string,
  ): Promise<ChatThread> {
    return await this.#openChat(facetName, id, props, queueId) as ChatThread;
  }

  async chatDescribe(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps,
  ): Promise<ResourceDescription> {
    return this.#chat(facetName, id, props).describe();
  }

  async chatAddObserver(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, queueId: string,
      observerId: string, userObjectId: string,
  ): Promise<void> {
    await this.#chat(facetName, id, props).addObserver(observerId,
      this.ctx.exports.GoogleVerifier({ props: { userObjectId } }));
    this.#queues.get(queueId)!.addObserver(observerId);
  }

  /** The facet's verifyObserverAccess(), with each observer's verifier minted for its account. */
  async chatVerifyObserverAccess(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps,
      observers: Array<{id: string; userObjectId: string}>, subresources: string[],
  ): Promise<{allowedObserverIds: string[]}> {
    return this.#chat(facetName, id, props).verifyObserverAccess(
      observers.map(({id: observerId, userObjectId}) => ({
        id: observerId, verifier: this.ctx.exports.GoogleVerifier({ props: { userObjectId } }),
      })),
      subresources);
  }

  async chatRejectAction(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, actionId: number,
  ): ReturnType<GoogleChatGatekeeperImpl["rejectAction"]> {
    return this.#chat(facetName, id, props).rejectAction(actionId);
  }

  async chatApplyAction(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, actionId: number,
  ): Promise<void> {
    // As with Gmail above: the overseer passes an action-scoped git cache with every apply, and
    // validation follows the Gatekeeper interface even though Chat's applyAction() omits the
    // parameter, so the test passes a stand-in the same way.
    const cache = new RpcStub(new TestGitCache());
    try {
      await (this.#chat(facetName, id, props) as unknown as {
        applyAction(actionId: number, cache: RpcStub<TestGitCache>): Promise<void>;
      }).applyAction(actionId, cache);
    } finally {
      cache[Symbol.dispose]();
    }
  }

  async chatRevertAction(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, actionId: number,
  ): ReturnType<GoogleChatGatekeeperImpl["revertAction"]> {
    return this.#chat(facetName, id, props).revertAction(actionId);
  }

  /** Make the facet wait `ms` for a token's account (see GoogleChatGatekeeperImpl above). */
  async chatSetProfileTimeout(facetName: string, id: string, props: GoogleChatGatekeeperImplProps, ms: number): Promise<void> {
    await this.#chat(facetName, id, props).testSetProfileTimeout(ms);
  }

  /** The facet's storage keys under a prefix, to see what it still holds. */
  async chatStorageKeys(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, prefix: string,
  ): Promise<string[]> {
    return (this.#chat(facetName, id, props) as unknown as TestChat).testStorageKeys(prefix);
  }

  /**
   * Date every attached file the facet keeps, and every send it has not seen the approval queue
   * take, this much earlier, as if that much time had passed.
   */
  async chatAgeAttachments(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, ms: number,
  ): Promise<void> {
    await (this.#chat(facetName, id, props) as unknown as TestChat).testAgeAttachments(ms);
  }

  failNextObservation(queueId: string, title: string): void {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    queue.failNextObservation(title);
  }


  // ── Google Tasks ────────────────────────────────────────────────────

  #tasks(facetName: string, id: string, props: GoogleTasksGatekeeperImplProps) {
    const exports = this.ctx.exports as unknown as {
      GoogleTasksGatekeeperImpl(options: { props: GoogleTasksGatekeeperImplProps }):
        DurableObjectClass<GoogleTasksGatekeeperImpl>;
    };
    return this.ctx.facets.get<GoogleTasksGatekeeperImpl>(facetName, () => ({
      id, class: exports.GoogleTasksGatekeeperImpl({ props }),
    }));
  }

  async tasksStartSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    queueId: string, rejection?: string,
  ): Promise<void> {
    this.#queues.set(queueId, new TestApprovalQueue(rejection));
    this.#tasks(facetName, id, props);
  }

  async openTasksAccountSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, queueId: string,
  ): Promise<GoogleTasksSession> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    using queueStub = new RpcStub(queue);
    return await this.#tasks(facetName, id, props).startSession(queueStub) as GoogleTasksSession;
  }

  async openTaskListSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, queueId: string,
  ): Promise<GoogleTaskList> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    using queueStub = new RpcStub(queue);
    return await this.#tasks(facetName, id, props).startSession(queueStub) as GoogleTaskList;
  }

  #mintedTasks = new Map<string, { id: string; class: DurableObjectClass<GoogleTasksGatekeeperImpl> }>();

  async tasksMintBinding(
    facetName: string, id: string, userObjectId: string, url: string, queueId: string,
  ): Promise<void> {
    this.#queues.set(queueId, new TestApprovalQueue());
    const user = this.ctx.exports.GatekeeperUserImpl({ props: { userObjectId } });
    const { class: gkClass } = await user.getGatekeeperClassFor(url);
    this.#mintedTasks.set(facetName, {
      id,
      class: gkClass as DurableObjectClass<GoogleTasksGatekeeperImpl>,
    });
  }

  async openMintedTaskListSession(
    facetName: string, queueId: string,
  ): Promise<GoogleTaskList> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    const minted = this.#mintedTasks.get(facetName);
    if (!minted) throw new Error(`Minted facet ${facetName} not initialized`);
    using queueStub = new RpcStub(queue);
    const facet = this.ctx.facets.get<GoogleTasksGatekeeperImpl>(facetName, () => minted);
    return await facet.startSession(queueStub) as GoogleTaskList;
  }

  async tasksDescribe(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<ResourceDescription> {
    return this.#tasks(facetName, id, props).describe();
  }

  async tasksGetTypes(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<string> {
    return this.#tasks(facetName, id, props).getTypeScriptTypes();
  }

  async tasksGetAutoApprovableActions(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<ActionKind[]> {
    return this.#tasks(facetName, id, props).getAutoApprovableActions();
  }

  /**
   * Applies one action through `applyActions()`, throwing the failure it reports. Callers name
   * actions in the order the Workshop would list them; the list itself is theirs to keep honest.
   */
  async tasksApplyAction(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, actionId: number,
  ): Promise<void> {
    const cache = new RpcStub(new TestGitCache());
    try {
      const { failed } = await this.#tasks(facetName, id, props).applyActions({ branch: null }, [actionId], cache);
      if (failed !== undefined) throw new Error(failed.message);
    } finally {
      cache[Symbol.dispose]();
    }
  }

  /** The facet's `startSession()` with a queue and view of the caller's, for the branch harness. */
  async tasksStartBranchSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    queue: RpcStub<ApprovalQueue>, branch: BranchView,
  ): Promise<GoogleTasksSession> {
    // The stub's parameter type is the queue's unwrapped shape, which a generic method keeps a
    // stub from matching; the value is the stub the Workshop would pass.
    return await this.#tasks(facetName, id, props).startSession(queue as never, branch) as GoogleTasksSession;
  }

  /** The facet's `applyActions()`, for the branch harness. */
  async tasksApplyActions(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    branch: BranchView, actions: number[], cache: RpcStub<GitCache>,
  ): Promise<ApplyActionsResult> {
    return this.#tasks(facetName, id, props).applyActions(branch, actions, cache);
  }

  async tasksRejectAction(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, actionId: number,
  ): Promise<void> {
    await this.#tasks(facetName, id, props).rejectAction(actionId);
  }

  async tasksVerifyObserverAccess(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
    observers: Array<{ id: string; userObjectId: string }>, subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    return this.#tasks(facetName, id, props).verifyObserverAccess(
      observers.map(({ id: observerId, userObjectId }) => ({
        id: observerId, verifier: this.ctx.exports.GoogleVerifier({ props: { userObjectId } }),
      })),
      subresources,
    );
  }

  async tasksGetHistoricalSubresources(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps,
  ): Promise<string[]> {
    return this.#tasks(facetName, id, props).getHistoricalSubresources();
  }
  // ── Google Calendar ─────────────────────────────────────────────────

  #calendar(facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps) {
    const exports = this.ctx.exports as unknown as {
      GoogleCalendarGatekeeperImpl(options: {props: GoogleCalendarGatekeeperImplProps}):
        DurableObjectClass<GoogleCalendarGatekeeperImpl>;
    };
    return this.ctx.facets.get<GoogleCalendarGatekeeperImpl>(facetName, () => ({
      id, class: exports.GoogleCalendarGatekeeperImpl({props}),
    }));
  }

  async calendarStartSession(
      facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps, queueId: string,
  ): Promise<void> {
    this.#queues.set(queueId, new TestApprovalQueue());
    this.#calendar(facetName, id, props);
  }

  async openCalendarSession(
      facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps, queueId: string,
  ): Promise<GoogleCalendarSession> {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    using queueStub = new RpcStub(queue);
    // Typed as the writable session, so a read-only connection's tests can call the write methods
    // its reader lacks.
    return await this.#calendar(facetName, id, props).startSession(queueStub) as GoogleCalendarSession;
  }

  async calendarDescribe(facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps) {
    return this.#calendar(facetName, id, props).describe();
  }

  async calendarAutoApprovable(
      facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps,
  ): Promise<ActionKind[]> {
    return this.#calendar(facetName, id, props).getAutoApprovableActions();
  }

  async calendarAddObserver(
      facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps,
      observerId: string, userObjectId: string,
  ): Promise<void> {
    await this.#calendar(facetName, id, props).addObserver(observerId,
      this.ctx.exports.GoogleVerifier({ props: { userObjectId } }));
  }

  /** The facet's verifyObserverAccess(), with each observer's verifier minted for its account. */
  async calendarVerifyObserverAccess(
      facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps,
      observers: Array<{id: string; userObjectId: string}>, subresources: string[],
  ): Promise<{allowedObserverIds: string[]}> {
    return this.#calendar(facetName, id, props).verifyObserverAccess(
      observers.map(({id: observerId, userObjectId}) => ({
        id: observerId, verifier: this.ctx.exports.GoogleVerifier({ props: { userObjectId } }),
      })),
      subresources);
  }

  async calendarApplyStorage(
      facetName: string, id: string, props: GoogleCalendarGatekeeperImplProps,
      operations: StorageOperation[],
  ): Promise<void> {
    // Installed on the prototype below; the facet's own type lacks it.
    const calendar = this.#calendar(facetName, id, props) as unknown as TestCalendar;
    await calendar.applyTestStorage(operations);
  }

  // ── BigQuery ────────────────────────────────────────────────────────

  #bigQuery(facetName: string, id: string, props: BigQueryGatekeeperImplProps) {
    const exports = this.ctx.exports as unknown as {
      BigQueryGatekeeperImpl(options: {props: BigQueryGatekeeperImplProps}):
        DurableObjectClass<BigQueryGatekeeperImpl>;
    };
    return this.ctx.facets.get<BigQueryGatekeeperImpl>(facetName, () => ({
      id, class: exports.BigQueryGatekeeperImpl({props}),
    }));
  }

  async bigQueryStartSession(
      facetName: string, id: string, props: BigQueryGatekeeperImplProps, queueId: string,
  ): Promise<void> {
    this.#queues.set(queueId, new TestApprovalQueue());
    this.#bigQuery(facetName, id, props);
  }

  /** The test approval queue a binding's sessions and observers share, made on first use. */
  #sharedQueue(queueId: string): TestApprovalQueue {
    let queue = this.#queues.get(queueId);
    if (!queue) this.#queues.set(queueId, queue = new TestApprovalQueue());
    return queue;
  }

  async bigQueryDescribe(
      facetName: string, id: string, props: BigQueryGatekeeperImplProps,
  ): Promise<ResourceDescription> {
    return await this.#bigQuery(facetName, id, props).describe();
  }

  async openBigQuerySession(
      facetName: string, id: string, props: BigQueryGatekeeperImplProps, queueId: string,
  ): Promise<BigQuerySession> {
    using queueStub = new RpcStub(this.#sharedQueue(queueId));
    return await this.#bigQuery(facetName, id, props).startSession(queueStub);
  }

  /** Admit an observer as the Overseer does, then let the queue refuse what excludes them. */
  async bigQueryAddObserver(
      facetName: string, id: string, props: BigQueryGatekeeperImplProps, queueId: string,
      observerId: string, userObjectId: string,
  ): Promise<void> {
    await this.#bigQuery(facetName, id, props).addObserver(observerId,
      this.ctx.exports.GoogleVerifier({ props: { userObjectId } }));
    this.#sharedQueue(queueId).addObserver(observerId);
  }

  async bigQueryVerifyObserverAccess(
      facetName: string, id: string, props: BigQueryGatekeeperImplProps,
      observers: Array<{ id: string; userObjectId: string }>, subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    return this.#bigQuery(facetName, id, props).verifyObserverAccess(
      observers.map(({ id: observerId, userObjectId }) =>
        ({ id: observerId, verifier: this.ctx.exports.GoogleVerifier({ props: { userObjectId } }) })),
      subresources);
  }

  async bigQueryApplyStorage(
      facetName: string, id: string, props: BigQueryGatekeeperImplProps,
      operations: StorageOperation[],
  ): Promise<void> {
    // Installed on the prototype below; the facet's own type lacks it.
    const bigQuery = this.#bigQuery(facetName, id, props) as unknown as TestBigQuery;
    await bigQuery.applyTestStorage(operations);
  }

  // ── Google Drive, Docs, Sheets and Slides ───────────────────────────

  #googleFile<T extends Rpc.DurableObjectBranded>(
      className: string, facetName: string, id: string, props: object,
  ): Fetcher<T> {
    const exports = this.ctx.exports as unknown as
      Record<string, (options: {props: object}) => DurableObjectClass<T>>;
    return this.ctx.facets.get<T>(facetName, () => ({id, class: exports[className]({props})}));
  }

  #workspace(facetName: string, id: string, binding: WorkspaceBinding) {
    switch (binding.kind) {
      case "doc":
        return this.#googleFile<GoogleDocGatekeeperImpl>("GoogleDocGatekeeperImpl", facetName, id, binding.props);
      case "sheets":
        return this.#googleFile<GoogleSheetsGatekeeperImpl>(
          "GoogleSheetsGatekeeperImpl", facetName, id, binding.props);
      case "slides":
        return this.#googleFile<GoogleSlidesGatekeeperImpl>(
          "GoogleSlidesGatekeeperImpl", facetName, id, binding.props);
      case "drive":
        return this.#googleFile<GoogleDriveGatekeeperImpl>(
          "GoogleDriveGatekeeperImpl", facetName, id, binding.props);
    }
  }

  async openDocSession(
      facetName: string, id: string, props: GoogleDocGatekeeperImplProps, queueId: string,
  ): Promise<GoogleDocSession> {
    using queueStub = new RpcStub(this.#sharedQueue(queueId));
    return await this.#googleFile<GoogleDocGatekeeperImpl>("GoogleDocGatekeeperImpl", facetName, id, props)
      .startSession(queueStub);
  }

  async openSheetsSession(
      facetName: string, id: string, props: GoogleSheetsGatekeeperImplProps, queueId: string,
  ): Promise<GoogleSpreadsheetSession> {
    using queueStub = new RpcStub(this.#sharedQueue(queueId));
    return await this.#googleFile<GoogleSheetsGatekeeperImpl>("GoogleSheetsGatekeeperImpl", facetName, id, props)
      .startSession(queueStub);
  }

  async openSlidesSession(
      facetName: string, id: string, props: GoogleSlidesGatekeeperImplProps, queueId: string,
  ): Promise<GooglePresentationSession> {
    using queueStub = new RpcStub(this.#sharedQueue(queueId));
    return await this.#googleFile<GoogleSlidesGatekeeperImpl>("GoogleSlidesGatekeeperImpl", facetName, id, props)
      .startSession(queueStub);
  }

  async openDriveSession(
      facetName: string, id: string, props: GoogleDriveGatekeeperImplProps, queueId: string,
  ): Promise<GoogleDriveSession> {
    using queueStub = new RpcStub(this.#sharedQueue(queueId));
    // The class serves every access level; a read and write binding's agent type is this one.
    return await this.#googleFile<GoogleDriveGatekeeperImpl>("GoogleDriveGatekeeperImpl", facetName, id, props)
      .startSession(queueStub) as unknown as GoogleDriveSession;
  }

  /** Admit an observer as the Overseer does, then let the queue refuse what excludes them. */
  async workspaceAddObserver(
      facetName: string, id: string, binding: WorkspaceBinding, queueId: string,
      observerId: string, userObjectId: string,
  ): Promise<void> {
    await this.#workspace(facetName, id, binding).addObserver(observerId,
      this.ctx.exports.GoogleVerifier({ props: { userObjectId } }));
    this.#sharedQueue(queueId).addObserver(observerId);
  }

  async workspaceVerifyObserverAccess(
      facetName: string, id: string, binding: WorkspaceBinding,
      observers: Array<{ id: string; userObjectId: string }>, subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    return this.#workspace(facetName, id, binding).verifyObserverAccess(
      observers.map(({ id: observerId, userObjectId }) =>
        ({ id: observerId, verifier: this.ctx.exports.GoogleVerifier({ props: { userObjectId } }) })),
      subresources);
  }

  // ── Google Chat and Gmail hooks, with these hooks standing in for the Overseer ──

  #hookQueue = new TestApprovalQueue();
  #hook: HookState = { received: [], failures: 0 };
  #gmailHook: GmailHookState = { received: [], failures: 0 };
  #firings = 0;
  /** Which gatekeeper bound the hook, and so which recording hook its firings get. */
  #hookKind: "chat" | "gmail" = "chat";

  /** Subscribe through the facet's own subscribeNewMessages(), keeping the controller it binds. */
  async chatSubscribe(facet: ChatFacet, options?: ChatSubscribeOptions): Promise<void> {
    const chat = this.#chat(facet.facetName, facet.id, facet.props) as unknown as TestChat;
    await chat.testRestoreThrough(this.ctx.id.toString(), facet);
    using queue = new RpcStub(new HookBindingQueue(this.ctx.storage));
    using capability = await chat.startSession(queue as never) as (ChatSpace | ChatThread) & Disposable;
    await capability.subscribeNewMessages(new RpcStub(new RecordingHook(this.#hook)), options);
    this.#hookKind = "chat";
  }

  /** Subscribe a Gmail binding, or one of its threads, keeping the controller it binds. */
  async gmailSubscribe(facet: GmailFacet, threadId?: string): Promise<void> {
    const gmail = this.#gatekeeper(facet.facetName, facet.id, facet.props) as unknown as TestGmail;
    await gmail.testGmailRestoreThrough(this.ctx.id.toString(), facet);
    using queue = new RpcStub(new HookBindingQueue(this.ctx.storage));
    using session = await gmail.startSession(queue as never) as GmailScopedSession & Disposable;
    using hook = new RpcStub(new GmailRecordingHook(this.#gmailHook));
    if (threadId === undefined) {
      await session.subscribeNewMessages(hook as never);
    } else {
      using thread = await session.getThread(threadId) as GmailThread & Disposable;
      await thread.subscribeNewMessages(hook as never);
    }
    this.#hookKind = "gmail";
  }

  async gmailDeliver(
      { facetName, id, props }: GmailFacet, params: GmailHookParams,
      callback: RpcStub<RpcTarget>, approvalQueue: RpcStub<RpcTarget>, messageId: string,
  ): Promise<void> {
    await (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
      .testGmailDeliver(params, callback, approvalQueue, messageId);
  }

  /**
   * Delivers `messageId` as a hook's firing does, to a hook that reads the message's first
   * attachment as a PDF, and returns the text it read.
   */
  async gmailDeliverPdf(facet: GmailFacet, messageId: string): Promise<string | undefined> {
    const read: { text?: string } = {};
    using callback = new RpcStub(new GmailPdfReadingHook(read));
    using approvalQueue = new RpcStub(this.#hookQueue);
    await this.gmailDeliver(facet, {}, callback, approvalQueue, messageId);
    return read.text;
  }

  async chatDeliver(
      { facetName, id, props }: ChatFacet, params: ChatHookParams,
      callback: RpcStub<RpcTarget>, approvalQueue: RpcStub<RpcTarget>, message: ChatMessageRaw,
  ): Promise<void> {
    await (this.#chat(facetName, id, props) as unknown as TestChat)
      .testDeliver(params, callback, approvalQueue, message);
  }

  async chatEnableHook(): Promise<void> {
    await this.#hookController().enable(
      (this.ctx.exports as unknown as TestExports).TestHookInitiator({ props: { hooks: this.ctx.id.toString() } }),
      { workspaceId: "test-workspace" });
  }

  async chatDisableHook(): Promise<void> {
    await this.#hookController().disable();
  }

  /** Disable the hook bound before the latest one. */
  async chatDisablePreviousHook(): Promise<void> {
    await this.#hookController("previousHookController").disable();
  }

  #hookController(key = "hookController"): HookController<RpcTarget> {
    const controller = this.ctx.storage.kv.get<HookController<RpcTarget>>(key);
    if (!controller) throw new Error("No hook has been bound.");
    return controller;
  }

  async startHook() {
    this.#firings++;
    if (this.#hook.startHeld) {
      this.#hook.starting = true;
      while (this.#hook.startHeld) await scheduler.wait(5);
      this.#hook.starting = false;
    }
    if (this.#hook.admissionFailures) {
      this.#hook.admissionFailures--;
      throw new Error("The test Workshop failed to start the firing.");
    }
    const callback = this.#hookKind === "gmail"
      ? new GmailRecordingHook(this.#gmailHook)
      : new RecordingHook(this.#hook);
    return { callback, approvalQueue: new RpcStub(this.#hookQueue) };
  }

  setHookBehavior(behavior: Partial<Omit<HookState, "received">>): void {
    Object.assign(this.#hook, behavior);
  }

  /** Hold the hook's next observation titled `title` until released, as a firing in flight. */
  pauseHookObservation(title: string): void {
    this.#hookQueue.pauseObservation(title);
  }

  waitForPausedHookObservation(): Promise<void> {
    return this.#hookQueue.waitForPausedObservation();
  }

  /** Release the hook's held observation, which then throws `error` if given. */
  releasePausedHookObservation(error?: string): void {
    this.#hookQueue.releasePausedObservation(error);
  }

  /**
   * What the hook received, how many of its failures remain, what it queued and observed, whether
   * it holds an entry, whether a firing's start is held, and how many firings started.
   */
  readHook(): {
    received: ChatMessageInfo[]; failures: number; submissions: Array<{ actionId: number }>;
    observations: Array<{ title: string; subresources?: string[] }>; holding: boolean; starting: boolean;
    firings: number; description?: string;
  } {
    const { submissions, observations } = this.#hookQueue.read();
    return {
      received: this.#hook.received, failures: this.#hook.failures, submissions,
      observations: observations as Array<{ title: string; subresources?: string[] }>,
      holding: this.#hook.holding === true, starting: this.#hook.starting === true, firings: this.#firings,
      description: this.readHookDescription()?.description,
    };
  }

  /** The title and description the last subscription bound its hook with. */
  readHookDescription(): { title: string; description: string } | undefined {
    return this.ctx.storage.kv.get("hookDescription");
  }

  setGmailHookBehavior(behavior: Partial<Omit<GmailHookState, "received">>): void {
    Object.assign(this.#gmailHook, behavior);
  }

  /** What the Gmail hook received, how many of its failures remain, what it queued, and how many firings started. */
  readGmailHook(): {
    received: GmailMessageInfo[]; failures: number; submissions: Array<{ actionId: number }>;
    observations: Array<{ title: string }>; holding: boolean; firings: number;
  } {
    const { submissions, observations } = this.#hookQueue.read();
    return {
      received: this.#gmailHook.received, failures: this.#gmailHook.failures, submissions,
      observations: observations as Array<{ title: string }>, holding: this.#gmailHook.holding === true,
      firings: this.#firings,
    };
  }
}

const testGmailPrototype = GmailGatekeeperImpl.prototype as TestGmail;

type TestDurableObjectState = {ctx: {storage: DurableObjectStorage}};

function testStorage(instance: GmailGatekeeperImpl): DurableObjectStorage {
  return (instance as unknown as TestDurableObjectState).ctx.storage;
}

// These helpers are installed only in this test Worker. The exported class remains the production
// implementation, including its real capnweb-validated RPC surface.
testGmailPrototype.applyTestStorage = function(operations: StorageOperation[]): void {
  const storage = testStorage(this);
  for (const operation of operations) {
    if (operation.kind === "put") storage.kv.put(operation.key, operation.value);
    else storage.kv.delete(operation.key);
  }
};

testGmailPrototype.readTestStorage = function(): Array<[string, unknown]> {
  return [...testStorage(this).kv.list()];
};

testGmailPrototype.captureTestSnapshot = function(bytes: Uint8Array) {
  return new GmailForwardSnapshotStore(testStorage(this)).capture(bytes);
};

type TestCalendar = GoogleCalendarGatekeeperImpl & {
  applyTestStorage(operations: StorageOperation[]): void;
};

const testCalendarPrototype = GoogleCalendarGatekeeperImpl.prototype as TestCalendar;

/** The same storage writes, for a Calendar facet, to seed what an earlier version recorded. */
testCalendarPrototype.applyTestStorage = testGmailPrototype.applyTestStorage;

type TestBigQuery = BigQueryGatekeeperImpl & {
  applyTestStorage(operations: StorageOperation[]): void;
};

/** The same storage writes, for a BigQuery facet. */
(BigQueryGatekeeperImpl.prototype as TestBigQuery).applyTestStorage = testGmailPrototype.applyTestStorage;

/** Deliver through the target the facet's `[restore]()` returns for a hook's delivery stub. */
testGmailPrototype.testGmailDeliver = function(params, callback, queue, messageId) {
  return this[restore](params).deliver(callback as never, queue as never, messageId);
};

/** Screen through that same target, as the driver does before starting a screened hook's firing. */
testGmailPrototype.testGmailScreen = function(messageId) {
  return (this[restore]({}) as GmailScreenedHookDelivery).screen(messageId);
};

/** As testChatPrototype.testRestoreThrough, for a Gmail facet. */
testGmailPrototype.testGmailRestoreThrough = function(hooks, facet) {
  const { ctx } = this as unknown as { ctx: DurableObjectState };
  const exports = ctx.exports as unknown as TestExports;
  ctx.restore = async (params: GmailHookParams) => Object.assign(
    exports.TestGmailHookDelivery({ props: { hooks, facet, params } }), { [Symbol.dispose]() {} });
};

testGmailPrototype.runTestOperation = async function(
    queue: unknown, operation: string, args: unknown[],
): Promise<unknown> {
  const session = await this.startSession(queue as never) as GmailSession;
  const [id, value, extra, options] = args;
  try {
    switch (operation) {
  case "session.listLabels":
    return await session.listLabels();
  case "session.getMailboxAddress":
    return await session.getMailboxAddress();
  case "session.listSendAsAddresses":
    return await session.listSendAsAddresses();
  case "session.send":
    return await session.send(id as string[], value as string, extra as string, options as GmailComposeOptions);
  case "session.sendCaptureFailure":
  case "session.createDraftCaptureFailure": {
    const capture = GmailForwardSnapshotStore.prototype.capture;
    let captures = 0;
    GmailForwardSnapshotStore.prototype.capture = async function(bytes) {
      if (++captures === 2) throw new Error("test: attachment capture failed");
      return await capture.call(this, bytes);
    };
    try {
      if (operation === "session.sendCaptureFailure") {
        return await session.send(id as string[], value as string, extra as string,
          options as GmailComposeOptions);
      }
      const draft = await session.createDraft(id as GmailDraftInput);
      try {
        return await draft.getMetadata();
      } finally {
        disposeRpc(draft);
      }
    } finally {
      GmailForwardSnapshotStore.prototype.capture = capture;
    }
  }
  case "session.listThreads": {
    const cursor = await session.listThreads();
    try {
      const entries = await cursor.next();
      const result = entries?.map(entry => entry.info) ?? null;
      for (const entry of entries ?? []) disposeRpc(entry.thread);
      return result;
    } finally {
      disposeRpc(cursor);
    }
  }
  case "session.listMessages": {
    const cursor = await session.listMessages();
    try {
      const entries = await cursor.next();
      const result = entries?.map(entry => entry.info) ?? null;
      for (const entry of entries ?? []) disposeRpc(entry.message);
      return result;
    } finally {
      disposeRpc(cursor);
    }
  }
  case "session.searchThreads": {
    const cursor = await session.searchThreads(id as string);
    try {
      const entries = await cursor.next();
      const result = entries?.map(entry => entry.info) ?? null;
      for (const entry of entries ?? []) disposeRpc(entry.thread);
      return result;
    } finally {
      disposeRpc(cursor);
    }
  }
  case "session.searchMessages": {
    const cursor = await session.searchMessages(id as string);
    try {
      const entries = await cursor.next();
      const result = entries?.map(entry => entry.info) ?? null;
      for (const entry of entries ?? []) disposeRpc(entry.message);
      return result;
    } finally {
      disposeRpc(cursor);
    }
  }
  case "session.listedThreadAfterArchivingMessage": {
    // One thread capability from a list, read for the first time only after one of its messages
    // was archived through it.
    const cursor = await session.listThreads();
    try {
      const entries = await cursor.next();
      try {
        const entry = entries?.find(candidate => candidate.info.id === id);
        if (!entry) throw new Error(`Test thread was not found: ${String(id)}`);
        const messages = await entry.thread.messages();
        try {
          await messages[0].archive();
        } finally {
          for (const message of messages) disposeRpc(message);
        }
        return {listed: entry.info, afterwards: await entry.thread.getMetadata()};
      } finally {
        for (const candidate of entries ?? []) disposeRpc(candidate.thread);
      }
    } finally {
      disposeRpc(cursor);
    }
  }
  case "session.listDrafts": {
    const cursor = await session.listDrafts();
    try {
      const entries = await cursor.next();
      const result = entries?.map(entry => entry.info) ?? null;
      for (const entry of entries ?? []) disposeRpc(entry.draft);
      return result;
    } finally {
      disposeRpc(cursor);
    }
  }
  case "session.listDraftPages": {
    const cursor = await session.listDrafts();
    const pages = [];
    try {
      for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
        const entries = await cursor.next();
        if (!entries) return pages;
        pages.push(entries.map(entry => entry.info));
        for (const entry of entries) disposeRpc(entry.draft);
      }
      throw new Error("Test draft cursor did not terminate.");
    } finally {
      disposeRpc(cursor);
    }
  }
  case "session.getMessage":
    disposeRpc(await session.getMessage(id as string));
    return undefined;
  case "session.getThread":
    disposeRpc(await session.getThread(id as string));
    return undefined;
  case "session.getDraft":
    disposeRpc(await session.getDraft(id as string));
    return undefined;
  case "session.createDraft": {
    const draft = await session.createDraft(id as GmailDraftInput);
    try {
      return await draft.getMetadata();
    } finally {
      disposeRpc(draft);
    }
  }
  case "session.createLabel":
    return await session.createLabel(id as string);
  case "session.renameLabel":
    return await session.renameLabel(id as never, value as string);
  case "session.deleteLabel":
    return await session.deleteLabel(id as never);
  case "message.getMetadata":
    return await withMessage(session, id as string, message => message.getMetadata());
  case "message.getHeaders":
    return await withMessage(session, id as string, message => message.getHeaders());
  case "message.getMetadataTwice":
    return await withMessage(session, id as string, async message => ({
      first: await message.getMetadata(),
      second: await message.getMetadata(),
    }));
  case "message.markReadAndRefresh":
    return await withMessage(session, id as string, async message => {
      const before = await message.getMetadata();
      await message.markRead();
      const pending = await message.getMetadata();
      const cache = new RpcStub(new TestGitCache());
      try {
        await this.applyAction(value as number, cache);
      } finally {
        cache[Symbol.dispose]();
      }
      return {before, pending, after: await message.getMetadata()};
    });
  case "message.getContent":
    return await withMessage(session, id as string, message => message.getContent());
  case "message.attachments":
    return await withMessage(session, id as string, async message => {
      const entries = await message.attachments();
      try {
        return await Promise.all(entries.map(async entry => ({
          info: entry.info,
          content: entry.info.readable ? await entry.attachment.getContent() : undefined,
        })));
      } finally {
        for (const entry of entries) disposeRpc(entry.attachment);
      }
    });
  case "message.readPdf":
    return await withMessage(session, id as string, async message =>
      readPdfOf(await message.attachments(), value as number));
  case "message.cancelPdf":
    // Cancelled here, and not by the test: the cancel of a stream sent over RPC does not reach
    // the text while a piece of it is being waited for.
    return await withMessage(session, id as string, async message => {
      const reader = (await readPdfOf(await message.attachments(), value as number)).text.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      return first;
    });
  case "message.readAcrossDecision":
    // One message capability, read before and after the action that sends it is decided.
    return await withMessage(session, id as string, async message => {
      const before = await message.getMetadata();
      if (extra === "reject") {
        await this.rejectAction(value as number);
      } else {
        const cache = new RpcStub(new TestGitCache());
        try {
          await this.applyAction(value as number, cache);
        } finally {
          cache[Symbol.dispose]();
        }
      }
      try {
        return {before, after: await message.getMetadata()};
      } catch (error) {
        return {before, error: error instanceof Error ? error.message : String(error)};
      }
    });
  case "message.thread":
    return await withMessage(session, id as string, async message => {
      const thread = await message.thread();
      try {
        return await thread.getMetadata();
      } finally {
        disposeRpc(thread);
      }
    });
  case "message.threadMessages":
    // The thread capability a message opens, which is not the one getThread() returns.
    return await withMessage(session, id as string, async message => {
      const thread = await message.thread();
      try {
        const messages = await thread.messages();
        try {
          return await Promise.all(messages.map(member => member.getMetadata()));
        } finally {
          for (const member of messages) disposeRpc(member);
        }
      } finally {
        disposeRpc(thread);
      }
    });
  case "message.threadArchive":
    return await withMessage(session, id as string, async message => {
      const thread = await message.thread();
      try {
        return await thread.archive(value as string | undefined);
      } finally {
        disposeRpc(thread);
      }
    });
  case "message.reply":
    return await withMessage(session, id as string, message =>
      message.reply(value as string, extra as GmailReplyOptions));
  case "message.replyAll":
    return await withMessage(session, id as string, message =>
      message.replyAll(value as string, extra as GmailReplyOptions));
  case "message.forward":
    return await withMessage(session, id as string, message => message.forward(
      value as string[], extra as string, options as GmailComposeOptions));
  case "message.archive":
    return await withMessage(session, id as string, message => message.archive());
  case "message.mutate":
    return await withMessage(session, id as string, message => {
      switch (value) {
        case "archive": return message.archive();
        case "trash": return message.trash();
        case "markRead": return message.markRead();
        case "markUnread": return message.markUnread();
        case "star": return message.star();
        case "unstar": return message.unstar();
        default: throw new Error(`Unknown message mutation: ${String(value)}`);
      }
    });
  case "message.createReplyDraft": {
    return await withMessage(session, id as string, async message => {
      const draft = await message.createReplyDraft(value as string, extra as GmailReplyOptions);
      try {
        return await draft.getMetadata();
      } finally {
        disposeRpc(draft);
      }
    });
  }
  case "message.createReplyAllDraft": {
    return await withMessage(session, id as string, async message => {
      const draft = await message.createReplyAllDraft(value as string, extra as GmailReplyOptions);
      try {
        return await draft.getMetadata();
      } finally {
        disposeRpc(draft);
      }
    });
  }
  case "message.createForwardDraft": {
    return await withMessage(session, id as string, async message => {
      const draft = await message.createForwardDraft(
        value as string[], extra as string, options as GmailComposeOptions);
      try {
        return await draft.getMetadata();
      } finally {
        disposeRpc(draft);
      }
    });
  }
  case "message.applyLabel":
    return await withMessage(session, id as string, message => message.applyLabel(value as never));
  case "message.removeLabel":
    return await withMessage(session, id as string, message => message.removeLabel(value as never));
  case "thread.getMetadata": {
    const thread = await session.getThread(id as string);
    try {
      return await thread.getMetadata();
    } finally {
      disposeRpc(thread);
    }
  }
  case "thread.getMetadataTwice": {
    const thread = await session.getThread(id as string);
    try {
      return {first: await thread.getMetadata(), second: await thread.getMetadata()};
    } finally {
      disposeRpc(thread);
    }
  }
  case "thread.messages": {
    const thread = await session.getThread(id as string);
    try {
      const messages = await thread.messages();
      try {
        return await Promise.all(messages.map(message => message.getMetadata()));
      } finally {
        for (const message of messages) disposeRpc(message);
      }
    } finally {
      disposeRpc(thread);
    }
  }
  case "thread.mutate": {
    const thread = await session.getThread(id as string);
    const lastMessageId = extra as string | undefined;
    try {
      switch (value) {
        case "archive": return await thread.archive(lastMessageId);
        case "trash": return await thread.trash(lastMessageId);
        case "markRead": return await thread.markRead(lastMessageId);
        case "markUnread": return await thread.markUnread(lastMessageId);
        case "star": return await thread.star(lastMessageId);
        case "unstar": return await thread.unstar(lastMessageId);
        case "applyLabel": return await thread.applyLabel(options as never, lastMessageId);
        case "removeLabel": return await thread.removeLabel(options as never, lastMessageId);
        default: throw new Error(`Unknown thread mutation: ${String(value)}`);
      }
    } finally {
      disposeRpc(thread);
    }
  }
  case "thread.messagesVisibleTo": {
    const thread = await session.getThread(id as string);
    try {
      const messages = await thread.messagesVisibleTo(value as string);
      try {
        return await Promise.all(messages.map(message => message.getMetadata()));
      } finally {
        for (const message of messages) disposeRpc(message);
      }
    } finally {
      disposeRpc(thread);
    }
  }
  case "draft.getMetadata": {
    const draft = await session.getDraft(id as string);
    try {
      return await draft.getMetadata();
    } finally {
      disposeRpc(draft);
    }
  }
  case "draft.getContent": {
    const draft = await session.getDraft(id as string);
    try {
      return await draft.getContent();
    } finally {
      disposeRpc(draft);
    }
  }
  case "draft.attachments": {
    const draft = await session.getDraft(id as string);
    try {
      const entries = await draft.attachments();
      try {
        return await Promise.all(entries.map(async entry => ({
          info: entry.info,
          content: entry.info.readable ? await entry.attachment.getContent() : undefined,
        })));
      } finally {
        for (const entry of entries) disposeRpc(entry.attachment);
      }
    } finally {
      disposeRpc(draft);
    }
  }
  case "draft.addAttachment": {
    const draft = await session.getDraft(id as string);
    try {
      const attachment = await draft.addAttachment(value as GmailAttachmentInput);
      try {
        return {info: await attachment.getMetadata(), content: await attachment.getContent()};
      } finally {
        disposeRpc(attachment);
      }
    } finally {
      disposeRpc(draft);
    }
  }
  case "draft.removeAttachment":
  case "draft.removeAttachmentAcrossEdit":
  case "draft.addAttachmentAcrossEdit": {
    const draft = await session.getDraft(id as string);
    let entries: GmailDraftAttachmentEntry[] = [];
    let added: GmailDraftAttachment | undefined;
    try {
      if (operation !== "draft.addAttachmentAcrossEdit") entries = await draft.attachments();
      const attachment = operation === "draft.addAttachmentAcrossEdit"
        ? (added = await draft.addAttachment(value as GmailAttachmentInput))
        : entries[value as number]?.attachment;
      if (!attachment) throw new Error("No such draft attachment index.");
      if (operation === "draft.removeAttachment") return await attachment.remove();
      const before = {info: await attachment.getMetadata(), content: await attachment.getContent()};
      await draft.update(extra as GmailDraftPatch);
      const after = {info: await attachment.getMetadata(), content: await attachment.getContent()};
      await attachment.remove();
      const remaining = await draft.attachments();
      try {
        return {before, after, remaining: await Promise.all(remaining.map(async entry => ({
          info: entry.info, content: await entry.attachment.getContent(),
        })))};
      } finally {
        for (const entry of remaining) disposeRpc(entry.attachment);
      }
    } finally {
      if (added) disposeRpc(added);
      for (const entry of entries) disposeRpc(entry.attachment);
      disposeRpc(draft);
    }
  }
  case "draft.readPdf": {
    const draft = await session.getDraft(id as string);
    try {
      return await readPdfOf(await draft.attachments(), value as number);
    } finally {
      disposeRpc(draft);
    }
  }
  case "draft.readPdfAcrossRemoval": {
    // A draft's attachment is removed from it before its PDF text is asked for, or, with `extra`,
    // between asking for the text and reading it. The answer is what reading it failed with.
    const draft = await session.getDraft(id as string);
    let entries: GmailDraftAttachmentEntry[] = [];
    try {
      entries = await draft.attachments();
      const attachment = entries[value as number]?.attachment;
      if (!attachment) throw new Error("No such draft attachment index.");
      const asked = extra ? await attachment.readPdf() : undefined;
      await attachment.remove();
      try {
        return await new Response((asked ?? await attachment.readPdf()).text).text();
      } catch (error) {
        return {error: error instanceof Error ? error.message : String(error)};
      }
    } finally {
      for (const entry of entries) disposeRpc(entry.attachment);
      disposeRpc(draft);
    }
  }
  case "draft.update": {
    const draft = await session.getDraft(id as string);
    try {
      return await draft.update(value as GmailDraftPatch);
    } finally {
      disposeRpc(draft);
    }
  }
  case "draft.send": {
    const draft = await session.getDraft(id as string);
    try {
      return await draft.send();
    } finally {
      disposeRpc(draft);
    }
  }
  case "draft.delete": {
    const draft = await session.getDraft(id as string);
    try {
      return await draft.delete();
    } finally {
      disposeRpc(draft);
    }
  }
    default:
      throw new Error(`Unknown test Gmail operation: ${operation}`);
    }
  } finally {
    disposeRpc(session);
  }
};

// ── Google Chat test surface ──────────────────────────────────────────
//
// The minimal operation set the chat-actions behavior tests need. Each operation starts a real
// production session against the test approval queue and disposes everything it created, exactly
// as the Gmail helper above does.

type TestChat = GoogleChatGatekeeperImpl & {
  runChatTestOperation(queue: unknown, operation: string, args: unknown[]): Promise<unknown>;
  testDeliver(params: ChatHookParams, callback: unknown, queue: unknown, message: ChatMessageRaw): Promise<void>;
  testRestoreThrough(hooks: string, facet: ChatFacet): void;
  testStorageKeys(prefix: string): string[];
  testAgeAttachments(ms: number): void;
};

const testChatPrototype = GoogleChatGatekeeperImpl.prototype as TestChat;

/** Deliver through the target the facet's `[restore]()` returns for a hook's delivery stub. */
testChatPrototype.testDeliver = function(params, callback, queue, message) {
  return this[restore](params).deliver(callback as never, queue as never, message);
};

/**
 * Make this facet's ctx.restore() mint TestHookDelivery stubs that route back to `[restore]`,
 * disposable as a restored stub is.
 */
testChatPrototype.testRestoreThrough = function(hooks, facet) {
  const { ctx } = this as unknown as { ctx: DurableObjectState };
  const exports = ctx.exports as unknown as TestExports;
  ctx.restore = async (params: ChatHookParams) => Object.assign(
    exports.TestHookDelivery({ props: { hooks, facet, params } }), { [Symbol.dispose]() {} });
};

testChatPrototype.testStorageKeys = function(prefix) {
  const { ctx } = this as unknown as { ctx: DurableObjectState };
  return [...ctx.storage.kv.list({ prefix })].map(([key]) => key);
};

testChatPrototype.testAgeAttachments = function(ms) {
  const { ctx } = this as unknown as { ctx: DurableObjectState };
  for (const [key, allocation] of ctx.storage.kv.list<{ createdAt?: number }>({ prefix: "chat:attachmentAllocation:" })) {
    if (typeof allocation?.createdAt === "number") ctx.storage.kv.put(key, { ...allocation, createdAt: allocation.createdAt - ms });
  }
  for (const [key, at] of ctx.storage.kv.list<number>({ prefix: "chat:unsubmitted:" })) ctx.storage.kv.put(key, at - ms);
};

testChatPrototype.runChatTestOperation = async function(
    queue: unknown, operation: string, args: unknown[],
): Promise<unknown> {
  // These tests always bind a single conversation, so the session is the space capability.
  const space = await this.startSession(queue as never) as ChatSpace;
  const [first] = args;
  try {
    switch (operation) {
      case "space.post": {
        const {info, message} = await space.post(first as string, args[1] as ChatPostOptions | undefined);
        disposeRpc(message);
        return info;
      }
      case "space.getMessage": {
        const {info, message} = await space.getMessage(first as string);
        disposeRpc(message);
        return info;
      }
      case "message.reply": {
        const [, text] = args as [string, string];
        const {message} = await space.getMessage(first as string);
        try {
          const {info, message: reply} = await message.reply(text);
          disposeRpc(reply);
          return info;
        } finally {
          disposeRpc(message);
        }
      }
      case "thread.post": {
        const [, text] = args as [string, string];
        const {thread} = await space.getThread(first as string);
        try {
          const {info, message} = await thread.post(text);
          disposeRpc(message);
          return info;
        } finally {
          disposeRpc(thread);
        }
      }
      case "space.listMessages": {
        const cursor = await space.listMessages(first as ChatListMessagesOptions);
        const pages: ChatMessageInfo[][] = [];
        try {
          for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
            const entries = await cursor.next();
            if (!entries) return pages;
            pages.push(entries.map(entry => entry.info));
            for (const entry of entries) disposeRpc(entry.message);
          }
          throw new Error("Test chat cursor did not terminate.");
        } finally {
          disposeRpc(cursor);
        }
      }
      case "space.listMessagesRetry": {
        // First page denied, then retried: the pager must re-offer the same page.
        const cursor = await space.listMessages(first as ChatListMessagesOptions);
        try {
          let firstError = "";
          try {
            await cursor.next();
          } catch (error) {
            firstError = error instanceof Error ? error.message : String(error);
          }
          const entries = await cursor.next();
          const page = entries?.map(entry => entry.info) ?? null;
          for (const entry of entries ?? []) disposeRpc(entry.message);
          return {firstError, page};
        } finally {
          disposeRpc(cursor);
        }
      }
      default:
        throw new Error(`Unknown test Chat operation: ${operation}`);
    }
  } finally {
    disposeRpc(space);
  }
};
