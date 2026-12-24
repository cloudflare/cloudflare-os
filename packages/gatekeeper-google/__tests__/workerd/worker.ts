import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint, restore } from "cloudflare:workers";
import { GmailForwardSnapshotStore, type GmailForwardSnapshotReference } from "../../src/gmail-state";
import { GmailGatekeeperImpl, type GmailGatekeeperImplProps } from "../../src/gmail";
import { GoogleChatGatekeeperImpl, type GoogleChatGatekeeperImplProps } from "../../src/chat";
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
  HookController, ObservationDescription, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {TestGitCache} from "../test-git-cache";
import type {
  GmailAttachmentEntry, GmailDraft, GmailMessage, GmailMessageEntry, GmailMessageInfo, GmailPdfText,
  GmailScopedSession, GmailSession, GmailThread,
} from "../../src/types";
import type { GoogleCalendarSession } from "../../src/calendar-types";
import type {
  ChatMessageInfo, ChatNewMessageEntry, ChatSession, ChatSpace, ChatSubscribeOptions,
  ChatThread,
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
  GoogleChatGatekeeperImpl, GoogleDocGatekeeperImpl, GoogleDriveGatekeeperImpl,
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

/** The space's driver, unreachable as GmailHookDriver above is. */
export class ChatHookDriver extends GoogleChatHookDriver {
  override async forgetAccount(userObjectId: string): Promise<void> {
    if (this.ctx.storage.kv.get("test:unreachable")) throw new Error(UNREACHABLE);
    await super.forgetAccount(userObjectId);
  }
}

/**
 * The account, with trackHookDriver() held while its storage has `test:holdTracking`, so that a
 * test can act while an enable waits on it; `test:trackingHeld` says one is waiting.
 */
export class UserAccount extends GoogleUserAccount {
  override async trackHookDriver(driver: HookDriverRef): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    if (kv.get("test:holdTracking")) {
      kv.put("test:trackingHeld", true);
      while (kv.get("test:holdTracking")) await scheduler.wait(1);
      kv.delete("test:trackingHeld");
    }
    return await super.trackHookDriver(driver);
  }
}

type StorageOperation =
  | {kind: "put"; key: string; value: unknown}
  | {kind: "delete"; key: string};

type TestGmail = GmailGatekeeperImpl & {
  applyTestStorage(operations: StorageOperation[]): void;
  readTestStorage(): Array<[string, unknown]>;
  captureTestSnapshot(bytes: Uint8Array): Promise<GmailForwardSnapshotReference>;
  testCancelPdf(queue: unknown, messageId: string): Promise<string>;
  testReadPdfAcrossRemoval(queue: unknown, draftId: string, asked: boolean): Promise<{text?: string; error?: string}>;
  testGmailDeliver(params: GmailHookParams, callback: unknown, queue: unknown, messageId: string): Promise<void>;
  testGmailScreen(messageId: string): Promise<boolean>;
  testGmailRestoreThrough(hooks: string, facet: GmailFacet): void;
};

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
  #submissions: Array<{actionId: number; description: ActionDescription}> = [];
  #observations: ObservationDescription[] = [];
  #rejection?: string;
  #pausedTitle?: string;
  #pausedSkipCount = 0;
  #paused?: Promise<void>;
  #markPaused?: () => void;
  #release?: Promise<void>;
  #releasePaused?: () => void;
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

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    this.#observations.push(description);
    if (description.excludeObservers?.some(id => this.#activeObservers.has(id))) {
      throw new Error("An active observer cannot see this observation.");
    }
    if (description.title === this.#failTitle) {
      this.#failTitle = undefined;
      throw new Error("This observation was denied by the test.");
    }
    if (description.title === this.#pausedTitle) {
      if (this.#pausedSkipCount > 0) {
        this.#pausedSkipCount--;
      } else {
        this.#pausedTitle = undefined;
        this.#markPaused?.();
        await this.#release;
        this.#paused = undefined;
        this.#markPaused = undefined;
        this.#release = undefined;
        this.#releasePaused = undefined;
      }
    }
  }

  async submitAction(actionId: number, description: ActionDescription): Promise<void> {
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

  releasePausedObservation(): void {
    if (!this.#releasePaused) throw new Error("The test observation has not paused yet.");
    this.#releasePaused();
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

/** Keeps the controller a subscription binds, where the Overseer would store it. */
class HookBindingQueue extends TestApprovalQueue {
  constructor(private readonly storage: DurableObjectStorage) {
    super();
  }

  override async bindHook(controller: unknown): Promise<void> {
    this.storage.kv.put("hookController", controller);
  }
}

type HookState = {
  received: ChatMessageInfo[]; reply?: string; post?: string; failures: number; admissionFailures?: number;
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
      if (this.state.reply !== undefined) await entry.message.reply(this.state.reply);
      if (this.state.post !== undefined) await entry.conversation.post(this.state.post);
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

  #queue(queueId: string): TestApprovalQueue {
    const queue = this.#queues.get(queueId);
    if (!queue) throw new Error(`Unknown test approval queue: ${queueId}`);
    return queue;
  }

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
  ): Promise<ResourceDescription> {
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

  /**
   * Reads the start of the text of a message's first attachment, then cancels it, in the facet:
   * the cancel of a stream sent over RPC does not reach the text while a piece of it is awaited.
   */
  async gmailCancelPdf(
      facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string, messageId: string,
  ): Promise<string> {
    using queueStub = new RpcStub(this.#queue(queueId));
    return await (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
      .testCancelPdf(queueStub, messageId);
  }

  /**
   * Removes a draft's first attachment before its PDF text is asked for or, with `asked`, between
   * asking for the text and reading it. Read in the facet, where a failed text says what with.
   */
  async gmailReadPdfAcrossRemoval(
      facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string,
      draftId: string, asked: boolean,
  ): Promise<{text?: string; error?: string}> {
    using queueStub = new RpcStub(this.#queue(queueId));
    return await (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
      .testReadPdfAcrossRemoval(queueStub, draftId, asked);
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
  ): Promise<GmailSession> {
    using queueStub = new RpcStub(this.#queue(queueId));
    return await this.#gatekeeper(facetName, id, props).startSession(queueStub) as GmailSession;
  }

  /** Delivers one message through the facet's hook target, as a firing would, returning what arrived. */
  async gmailDeliverOnce(
      facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string, messageId: string,
  ): Promise<GmailMessageInfo[]> {
    const state: GmailHookState = { received: [], failures: 0 };
    using callback = new RpcStub(new GmailRecordingHook(state));
    using queueStub = new RpcStub(this.#queue(queueId));
    await (this.#gatekeeper(facetName, id, props) as unknown as TestGmail)
      .testGmailDeliver({}, callback, queueStub, messageId);
    return state.received;
  }

  async gmailScreen(
      facetName: string, id: string, props: GmailGatekeeperImplProps, messageId: string,
  ): Promise<boolean> {
    return (this.#gatekeeper(facetName, id, props) as unknown as TestGmail).testGmailScreen(messageId);
  }

  async readQueue(queueId: string) {
    return this.#queue(queueId).read();
  }

  pauseObservation(queueId: string, title: string, skipCount?: number): void {
    this.#queue(queueId).pauseObservation(title, skipCount);
  }

  waitForPausedObservation(queueId: string): Promise<void> {
    return this.#queue(queueId).waitForPausedObservation();
  }

  releasePausedObservation(queueId: string): void {
    this.#queue(queueId).releasePausedObservation();
  }

  pauseActionSubmission(queueId: string): void {
    this.#queue(queueId).pauseActionSubmission();
  }

  waitForPausedActionSubmission(queueId: string): Promise<void> {
    return this.#queue(queueId).waitForPausedActionSubmission();
  }

  releasePausedActionSubmission(queueId: string): void {
    this.#queue(queueId).releasePausedActionSubmission();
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
  ): Promise<GmailForwardSnapshotReference> {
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

  async #openChat(
      facetName: string, id: string, props: GoogleChatGatekeeperImplProps, queueId: string,
  ): Promise<ChatSession | ChatSpace | ChatThread> {
    using queueStub = new RpcStub(this.#queue(queueId));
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
    this.#queue(queueId).failNextObservation(title);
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
    using queueStub = new RpcStub(this.#queue(queueId));
    return await this.#tasks(facetName, id, props).startSession(queueStub) as GoogleTasksSession;
  }

  async openTaskListSession(
    facetName: string, id: string, props: GoogleTasksGatekeeperImplProps, queueId: string,
  ): Promise<GoogleTaskList> {
    using queueStub = new RpcStub(this.#queue(queueId));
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
    const minted = this.#mintedTasks.get(facetName);
    if (!minted) throw new Error(`Minted facet ${facetName} not initialized`);
    using queueStub = new RpcStub(this.#queue(queueId));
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
    using queueStub = new RpcStub(this.#queue(queueId));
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

  #hookController(): HookController<RpcTarget> {
    const controller = this.ctx.storage.kv.get<HookController<RpcTarget>>("hookController");
    if (!controller) throw new Error("No hook has been bound.");
    return controller;
  }

  startHook() {
    this.#firings++;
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

  /** What the hook received, how many of its failures remain, and what it queued and observed. */
  readHook(): {
    received: ChatMessageInfo[]; failures: number; submissions: Array<{ actionId: number }>;
    observations: Array<{ title: string; subresources?: string[] }>;
  } {
    const { submissions, observations } = this.#hookQueue.read();
    return {
      received: this.#hook.received, failures: this.#hook.failures, submissions,
      observations: observations as Array<{ title: string; subresources?: string[] }>,
    };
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

testGmailPrototype.testCancelPdf = async function(queue, messageId) {
  using session = await this.startSession(queue as never) as GmailSession & Disposable;
  using message = await session.getMessage(messageId) as GmailMessage & Disposable;
  const reader = (await readPdfOf(await message.attachments(), 0)).text.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  return first;
};

testGmailPrototype.testReadPdfAcrossRemoval = async function(queue, draftId, asked) {
  using session = await this.startSession(queue as never) as GmailSession & Disposable;
  using draft = await session.getDraft(draftId) as GmailDraft & Disposable;
  const entries = await draft.attachments();
  try {
    const {attachment} = entries[0];
    const pdf = asked ? await attachment.readPdf() : undefined;
    await attachment.remove();
    return {text: await new Response((pdf ?? await attachment.readPdf()).text).text()};
  } catch (error) {
    return {error: error instanceof Error ? error.message : String(error)};
  } finally {
    for (const entry of entries) disposeRpc(entry.attachment);
  }
};

// ── Google Chat test surface ──────────────────────────────────────────

type TestChat = GoogleChatGatekeeperImpl & {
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
