import type { AiChatMessage, WorkpieceId } from "@gadgets/workshop-shared/api";
import type { ChatBindingEntry } from "./storage-schema/overseer-storage";

/**
 * A chat's env as its log builds it up: the one reading of the binding names stamped on its
 * messages, shared by the agent's history replay (agent.ts), the turn-start naming chokepoint
 * (Overseer.prepareChatBindings) and what the Workshop is told a chat binds
 * (Overseer.listChatBindings), so that none of them can disagree with the env the agent is given.
 */
export class ChatEnv {
  /**
   * What each name resolves to, in the order the names entered: the first name for a target wins
   * reverse lookups (see nameOf).
   */
  readonly bindings: Map<string, ChatBindingEntry>;

  /**
   * Names in the chat's scope that resolve to nothing yet: those of connection requests still
   * pending, reserved from request time so that nothing else takes them before acceptance. A
   * denied request releases its name.
   */
  readonly claimed = new Set<string>();

  /**
   * Names a creation call took that has no result: one still under way, or one that failed. The
   * agent's env never has them (a failed call bound nothing, and one under way is the agent's own),
   * but a name given to anything else meanwhile must not collide with them.
   */
  readonly reserved = new Set<string>();

  /**
   * `initial` is where the log starts from: a compaction checkpoint's bindings, for the messages
   * after its boundary.
   */
  constructor(initial?: Iterable<[string, ChatBindingEntry]>) {
    this.bindings = new Map(initial);
  }

  /**
   * Binds `name` unless it is bound already: names are never rebound, so resolution is
   * replay-deterministic.
   */
  bind(name: string, entry: ChatBindingEntry): void {
    if (!this.bindings.has(name)) this.bindings.set(name, entry);
  }

  /** The name the chat's env holds for `id`, if any. */
  nameOf(id: WorkpieceId): string | undefined {
    for (let [name, entry] of this.bindings) {
      if (entry.type === "workpiece" && entry.id === id) return name;
    }
    return undefined;
  }

  // A creation call's name: bound to what it created, over whatever claimed the name first, as
  // the call itself recorded it; reserved where it has no result.
  #created(name: string, created: WorkpieceId | undefined): void {
    if (created === undefined) this.reserved.add(name);
    else this.bindings.set(name, {type: "workpiece", id: created});
  }

  /**
   * Takes in what `msg` introduces, as stamped on it: pasted resources, what a message was focused
   * on, the creations its tool calls recorded, a user's creations, an accepted connection, an agent
   * callback's arguments. What has no name stamped yet (see prepareChatBindings) introduces nothing.
   */
  take(msg: AiChatMessage): void {
    switch (msg.type) {
      case "message":
        for (let capsule of msg.capsules ?? []) {
          if (capsule.bindingName !== undefined) {
            this.bind(capsule.bindingName, {type: "workpiece", id: capsule.gatekeeperId});
          }
        }
        if (msg.focus?.bindingName !== undefined) {
          this.bind(msg.focus.bindingName, {type: "workpiece", id: msg.focus.gadgetId});
        }
        for (let call of msg.toolCalls ?? []) {
          switch (call.toolName) {
            case "createGadget":
              this.#created(call.input.bindingName, call.error ? undefined : call.output?.gadgetId);
              break;
            case "createWorktree":
              this.#created(call.input.bindingName, call.error ? undefined : call.output?.worktreeId);
              break;
            case "createExternalResource":
              this.#created(
                  call.input.bindingName, call.error ? undefined : call.output?.gatekeeperId);
              break;
          }
        }
        break;
      case "changes":
        // A user's creations; the agent's were bound by their creation calls already, and a
        // compaction boundary may swallow the call while this message survives.
        for (let {gadgetId, bindingName} of msg.createdGadgets ?? []) {
          this.bind(bindingName, {type: "workpiece", id: gadgetId});
        }
        for (let {worktreeId, bindingName} of msg.createdWorktrees ?? []) {
          this.bind(bindingName, {type: "workpiece", id: worktreeId});
        }
        break;
      case "connectionRequest":
        if (msg.bindingName === undefined) break;
        if (msg.state === "pending") {
          this.claimed.add(msg.bindingName);
        } else if (msg.state === "accepted" && msg.gatekeeperId !== undefined) {
          this.bind(msg.bindingName, {type: "workpiece", id: msg.gatekeeperId});
        }
        break;
      case "agentCallback":
        // Absent on a message from before durable calls, whose arguments are gone.
        if (msg.bindingName !== undefined) {
          this.bindings.set(msg.bindingName, {type: "value", messageSequence: msg.sequence});
        }
        break;
    }
  }
}
