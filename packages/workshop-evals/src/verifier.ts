import { setTimeout as delay } from "node:timers/promises";
import type { RpcCompatible, RpcStub } from "capnweb";
import type { AgentTurnResult, WorkshopAgentSession } from "@gadgets/integration-tests/agent-session";
import type {
  ActionLogEntry, AiChatMessage, AiChatMetadata, ChatEmbeds, GadgetClient, WorkpieceId,
  WorkpieceSummary,
} from "@gadgets/workshop-shared/api";
import type { EvalCheck, EvalCheckOutcome } from "./task.js";
import { RenderedView, ViewHostError } from "./view-host.js";

const EVIDENCE_LIMIT = 2_000;
const VERIFIER_THREW = "verifier.threw";

/**
 * Infrastructure error thrown when required subagent chat/observation reads fail during
 * verification or snapshot capture, so the trial is never cached as a valid model failure.
 */
export class SubagentSnapshotError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SubagentSnapshotError";
  }
}

export type VerifierSession = Pick<
  WorkshopAgentSession,
  "openGadget" | "connectionDrops" | "readBlobText" | "listActions" | "listChats" |
  "getChatHistory" | "readGadgetFiles"
> & Partial<Pick<WorkshopAgentSession, "readCommitFiles">>;

/** The chat as the Workshop recorded it when the turn ended. */
export type VerifierChat = Pick<AgentTurnResult, "history" | "compactions" | "usage">;

function truncate(value: string): string {
  return value.length > EVIDENCE_LIMIT ? `${value.slice(0, EVIDENCE_LIMIT)}...` : value;
}

function connectTyped<Session extends RpcCompatible<Session>>(
    client: RpcStub<GadgetClient>, chatId: number): Promise<RpcStub<Session>>;
function connectTyped(client: RpcStub<GadgetClient>, chatId: number) {
  return client.connectToGadget(chatId);
}

/** Find the single Gadget with the exact title required by a task. */
export function resolveGadget(
    workpieces: readonly WorkpieceSummary[], title: string): WorkpieceId {
  const matches = workpieces.filter(
      workpiece => workpiece.type === "gadget" && workpiece.title === title);
  const match = matches.at(0);
  if (matches.length !== 1 || match === undefined) {
    const built = workpieces.map(workpiece => JSON.stringify(workpiece.title)).join(", ");
    throw new Error(`Expected exactly one Gadget titled ${JSON.stringify(title)}, ` +
      `found ${matches.length} among [${built}]`);
  }
  return match.id;
}

/** A reply's non-empty lines, trimmed, without the code fences agents often wrap answers in. */
export function replyLines(reply: string): string[] {
  return reply.split("\n").map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("```"));
}

/** Runs independent functional checks against the agent's provisional Gadget branch. */
export class EvalVerifier {
  readonly workpieces: readonly WorkpieceSummary[];
  /** This turn's chat messages, oldest first: what the agent said and did, and the cards it made. */
  readonly messages: readonly AiChatMessage[];
  /** What the agent said in chat during this turn, oldest first. Empty when it only acted. */
  readonly replies: readonly string[];
  readonly chat: VerifierChat;
  readonly #session: VerifierSession;
  readonly #checks: EvalCheck[] = [];
  readonly #pending: Promise<void>[] = [];
  #hostFailure: ViewHostError | SubagentSnapshotError | undefined;

  constructor(
      session: VerifierSession, workpieces: readonly WorkpieceSummary[],
      messages: readonly AiChatMessage[] = [],
      chat: VerifierChat = { history: [], compactions: [], usage: {} }) {
    this.#session = session;
    this.workpieces = workpieces;
    this.messages = messages;
    this.replies = messages.flatMap(message =>
      message.type === "message" && message.author.type === "agent" ? [message.message] : []);
    this.chat = chat;
  }

  async check(id: string, body: () => Promise<EvalCheckOutcome>): Promise<void> {
    if (this.#checks.some(check => check.id === id)) {
      throw new Error(`Duplicate eval check ID ${JSON.stringify(id)} within one turn`);
    }
    const index = this.#checks.length;
    this.#checks.push({ id, pass: false, evidence: "check did not complete" });
    const settled = this.#run(index, id, body);
    this.#pending.push(settled);
    await settled;
  }

  async connect<Session extends RpcCompatible<Session>>(
      gadgetTitle: string): Promise<RpcStub<Session>> {
    const opened = await this.#session.openGadget(
        resolveGadget(this.workpieces, gadgetTitle));
    try {
      return connectTyped<Session>(opened.client, opened.chatId);
    } finally {
      opened.client[Symbol.dispose]();
    }
  }

  /** The writes the agent last asked of a connection in this workspace, newest first: a page of the log. */
  writes() {
    return this.#logged("action");
  }

  /** The reads of a connection last logged in this workspace, newest first: a page of the log. */
  reads() {
    return this.#logged("observation");
  }

  /** All observation entries logged in this workspace, paging through `nextBeforeId` (bounded at 20 pages). */
  async allReads(): Promise<Extract<ActionLogEntry, { type: "observation" }>[]> {
    const entries: Extract<ActionLogEntry, { type: "observation" }>[] = [];
    let beforeId: number | undefined;
    for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
      const page = await this.#session.listActions({
        filter: "observation",
        ...(beforeId !== undefined ? { beforeId } : {}),
      });
      for (const entry of page.entries) {
        if (entry.type === "observation") entries.push(entry);
      }
      if (page.nextBeforeId === undefined) break;
      beforeId = page.nextBeforeId;
    }
    return entries;
  }


  /** Every chat thread in the workspace (main chat plus any spawned subagent runs). */
  chats(): Promise<AiChatMetadata[]> {
    return this.#session.listChats();
  }

  /** Full canonical message history of any chat in the workspace. */
  chatHistory(chatId: number): Promise<AiChatMessage[]> {
    return this.#session.getChatHistory(chatId);
  }

  /** Current UTF-8 text files of the Gadget titled `gadgetTitle` (including uncommitted branch edits). */
  async gadgetFiles(gadgetTitle: string): Promise<Record<string, string>> {
    const gadgetId = resolveGadget(this.workpieces, gadgetTitle);
    try {
      return await this.#session.readGadgetFiles(gadgetId);
    } catch (error) {
      throw error instanceof SubagentSnapshotError
        ? error
        : new SubagentSnapshotError(
            `Failed to read files for Gadget ${JSON.stringify(gadgetTitle)}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error });
    }
  }

  /** UTF-8 text files stored in a specific workspace git commit OID, if supported by the session. */
  async commitFiles(commitId: string): Promise<Record<string, string> | undefined> {
    if (!this.#session.readCommitFiles) return undefined;
    try {
      return await this.#session.readCommitFiles(commitId);
    } catch (error) {
      throw error instanceof SubagentSnapshotError
        ? error
        : new SubagentSnapshotError(
            `Failed to read commit ${commitId}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error });
    }
  }



  async #logged<Type extends ActionLogEntry["type"]>(
      type: Type): Promise<Extract<ActionLogEntry, { type: Type }>[]> {
    const { entries } = await this.#session.listActions({ filter: type });
    return entries.filter(
        (entry): entry is Extract<ActionLogEntry, { type: Type }> => entry.type === type);
  }

  /**
   * Runs `html`, an `<inline-html>` view of this chat, as the Workshop runs it (see RenderedView).
   * `embeds` is its message's pinned files, which the view reads through this chat's session.
   */
  openView(html: string, embeds: ChatEmbeds = {}): Promise<RenderedView> {
    return RenderedView.open(html, {oids: embeds, readText: oid => this.#session.readBlobText(oid)});
  }

  /**
   * Runs `verify` and returns its checks. Throws instead when a check failed while the Workshop
   * connection dropped, or when the browser running a view failed, since such a failure says
   * nothing about the agent's work.
   */
  async collect(verify: (verifier: EvalVerifier) => Promise<void>): Promise<EvalCheck[]> {
    const drops = this.#session.connectionDrops;
    try {
      await verify(this);
    } catch (error) {
      this.#noteHostFailure(error);
      this.#checks.push({ id: VERIFIER_THREW, pass: false, evidence: truncate(String(error)) });
    }
    await Promise.all(this.#pending);
    if (this.#hostFailure !== undefined) throw this.#hostFailure;
    if (this.#checks.some(check => !check.pass)) {
      // A check can see its RPC fail before the session counts the drop behind it.
      await delay(0);
      if (this.#session.connectionDrops !== drops) {
        throw new Error("The Workshop connection dropped during verification");
      }
    }
    return this.#checks;
  }

  results(): EvalCheck[] {
    return this.#checks.map(check => ({ ...check }));
  }

  async #run(index: number, id: string, body: () => Promise<EvalCheckOutcome>): Promise<void> {
    try {
      this.#checks[index] = { id, ...await body() };
    } catch (error) {
      this.#noteHostFailure(error);
      this.#checks[index] = { id, pass: false, evidence: truncate(String(error)) };
    }
  }

  #noteHostFailure(error: unknown): void {
    if (error instanceof ViewHostError || error instanceof SubagentSnapshotError) {
      this.#hostFailure ??= error;
    }
  }
}
