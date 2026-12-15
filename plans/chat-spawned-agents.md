# Plan: Chat-spawned agents on `SpawnedAgent`

## Goal

A workspace chat should be able to delegate parallel work (research across large sources, multi-module coding in isolated worktrees, multi-lens code review, and peer-to-peer specialist collaboration) without pausing for a human `requestConnection("agent-spawner")` approval or creating a second, parallel agent subsystem.

The same core extensions belong on `SpawnedAgent` (`plans/navigate-agents.md`) so Gadgets and chats share one spawned-agent model, one durable queue (`PendingAgentCallRecord`), and explicit capability passing.

## Background and motivation

Today `AgentSpawnerBinding` (`packages/workshop-backend/src/agent-spawner-binding.d.ts`) serves Gadget-owned background agents well, but leaves five gaps for interactive delegation (and for Gadgets that want structured outcomes or mid-run coordination):

1. **Zero-setup chat delegation does not exist.** Unless a chat already holds an approved spawner, delegating requires `requestConnection("agent-spawner")` (`agent.ts:1590-1595`) plus accepting pending bindings (`overseer.ts:19667-19679`).
2. **`SpawnedAgent` has no message, outcome, or stop operations.** `plans/navigate-agents.md` reserved `SpawnedAgent` for posting ordinary text messages, reading back replies, and managing spawned runs, leaving only `getAgent()` and `getChatToken()` in #1148.
3. **`pendingAgentCalls` does not deliver mid-turn.** Callbacks drain on idle delivery, turn teardown, message-preparation release, constructor recovery, and alarms (`overseer.ts:1602-1608, 2867-2870, 8021-8024, 11145-11149, 11205`), never at step boundaries of a running turn. Two running spawned agents cannot exchange findings mid-run without exiting their turns first.
4. **There is no read-only code snapshot for a Gadget.** An agent's `env.<NAME>` Gadget binding exposes `.rpc` and `.exports` (`overseer.ts:4588-4592`). A review agent inspecting a Gadget should receive an immutable commit snapshot rather than live Gadget RPC authority.
5. **Waiting cannot live inside `executeCode`.** `executeCodeMode` (`overseer.ts:12784-12811`) runs inside a transient Dynamic Worker that cannot be aborted mid-run, cannot survive a DO restart, and cannot receive mid-turn messages while blocked.

Four behavioral evals in PR #1403 (`subagent-parallel-research`, `subagent-parallel-build`, `subagent-parallel-review`, `subagent-lane-interaction`) measure these four workflows end to end.

## Rejected alternative: four dedicated chat subagent tools

We considered adding four new first-class chat tools (`spawnSubagents`, `sendSubagentMessage`, `waitSubagents`, `stopSubagent`) with a chat-only lineage, a tree-wide peer name lookup table, arbitrary limits (8 concurrent, 32 total, depth 2), and peer delivery piggybacked onto human `queuedSteers`.

Rejected for four reasons:

- **Parallel mechanism:** Leaves `AgentSpawner` and `SpawnedAgent` unused while introducing a second way to spawn, track, and message agents.
- **Gadget exclusion:** A Gadget orchestrating parallel research or code review cannot use chat-only harness tools.
- **Name-based authority:** Looking up peers by global tree name or bindings by string names into `env` breaks literal capability passing (#750, #774).
- **Steer and cap sprawl:** Piggybacking automated peer messages onto human `queuedSteers` breaks #809's shared-user Stop-to-draft contract and forces composer special cases; arbitrary concurrency/depth caps require a separate reservation subsystem (#659, #817, #1175).

## Architecture: API and storage surface first

<svg viewBox="0 0 920 340" xmlns="http://www.w3.org/2000/svg" font-family="ui-sans-serif, system-ui, sans-serif">
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor"/>
    </marker>
  </defs>

  <!-- Column 1: Callers -->
  <rect x="12" y="14" width="248" height="258" rx="10" fill="none" stroke="var(--border, #999)" stroke-width="1.3"/>
  <text x="26" y="38" font-size="13" font-weight="600" fill="var(--fg, currentColor)">Callers (one SpawnedAgent model)</text>

  <rect x="24" y="54" width="224" height="92" rx="8" fill="var(--surface, none)" stroke="var(--accent, #2563eb)" stroke-width="1.4"/>
  <text x="36" y="76" font-size="13" font-weight="600" fill="var(--fg, currentColor)">Workspace Chat (env.AGENTS)</text>
  <text x="36" y="96" font-size="11" fill="var(--muted, currentColor)">2-phase create() -&gt; start()</text>
  <text x="36" y="113" font-size="11" fill="var(--muted, currentColor)">Staged per executeCode invocation,</text>
  <text x="36" y="130" font-size="11" fill="var(--muted, currentColor)">committed at commitAgentStep</text>

  <rect x="24" y="162" width="224" height="94" rx="8" fill="var(--surface, none)" stroke="var(--border, #999)" stroke-width="1.2"/>
  <text x="36" y="184" font-size="13" font-weight="600" fill="var(--fg, currentColor)">Gadget DO (AgentSpawnerBinding)</text>
  <text x="36" y="204" font-size="11" fill="var(--muted, currentColor)">Immediate persistent SpawnedAgent</text>
  <text x="36" y="221" font-size="11" fill="var(--muted, currentColor)">via ctx.restore(); unchanged</text>
  <text x="36" y="238" font-size="11" fill="var(--muted, currentColor)">static env and #gadgetReach</text>

  <!-- Column 2: Extended SpawnedAgent -->
  <rect x="296" y="14" width="320" height="258" rx="10" fill="none" stroke="var(--accent, #2563eb)" stroke-width="1.4"/>
  <text x="310" y="38" font-size="13" font-weight="600" fill="var(--fg, currentColor)">Extended SpawnedAgent (#1148)</text>

  <rect x="308" y="52" width="296" height="46" rx="6" fill="var(--surface, none)" stroke="var(--border, #999)"/>
  <text x="320" y="71" font-size="12" font-weight="600" fill="var(--fg, currentColor)">sendMessage(text)</text>
  <text x="320" y="88" font-size="11" fill="var(--muted, currentColor)">PendingAgentCallRecord (kind: "text"), steered mid-turn + wake</text>

  <rect x="308" y="106" width="296" height="48" rx="6" fill="var(--surface, none)" stroke="var(--border, #999)"/>
  <text x="320" y="125" font-size="12" font-weight="600" fill="var(--fg, currentColor)">getMessageSender() / peerSenders</text>
  <text x="320" y="142" font-size="11" fill="var(--muted, currentColor)">Send-only peer capability (@skipRpcValidation for Gadgets)</text>

  <rect x="308" y="162" width="296" height="46" rx="6" fill="var(--surface, none)" stroke="var(--border, #999)"/>
  <text x="320" y="181" font-size="12" font-weight="600" fill="var(--fg, currentColor)">getOutcome()</text>
  <text x="320" y="198" font-size="11" fill="var(--muted, currentColor)">Task-scoped status + lastReply (frozen on human handoff)</text>

  <rect x="308" y="216" width="296" height="44" rx="6" fill="var(--surface, none)" stroke="var(--border, #999)"/>
  <text x="320" y="235" font-size="12" font-weight="600" fill="var(--fg, currentColor)">stop()</text>
  <text x="320" y="251" font-size="11" fill="var(--muted, currentColor)">Cancels running/paused turn and clears queued text</text>

  <!-- Column 3: Literal Capabilities -->
  <rect x="652" y="14" width="256" height="258" rx="10" fill="none" stroke="var(--border, #999)" stroke-width="1.3"/>
  <text x="666" y="38" font-size="13" font-weight="600" fill="var(--fg, currentColor)">Literal Capabilities</text>

  <rect x="664" y="54" width="232" height="60" rx="6" fill="var(--surface, none)" stroke="var(--border, #999)"/>
  <text x="676" y="74" font-size="12" font-weight="600" fill="var(--fg, currentColor)">Worktrees</text>
  <text x="676" y="91" font-size="11" fill="var(--muted, currentColor)">createWorktree -&gt; commit OID -&gt;</text>
  <text x="676" y="106" font-size="11" fill="var(--muted, currentColor)">env.GIT.newWorktree(oid)</text>

  <rect x="664" y="126" width="232" height="60" rx="6" fill="var(--surface, none)" stroke="var(--border, #999)"/>
  <text x="676" y="146" font-size="12" font-weight="600" fill="var(--fg, currentColor)">Immutable Code Snapshot</text>
  <text x="676" y="163" font-size="11" fill="var(--muted, currentColor)">env.&lt;NAME&gt;.code.snapshot()</text>
  <text x="676" y="178" font-size="11" fill="var(--muted, currentColor)">Read-only worktree + gadget provenance</text>

  <rect x="664" y="198" width="232" height="60" rx="6" fill="var(--surface, none)" stroke="var(--border, #999)"/>
  <text x="676" y="218" font-size="12" font-weight="600" fill="var(--fg, currentColor)">Execution-Scoped Grants</text>
  <text x="676" y="235" font-size="11" fill="var(--muted, currentColor)">Opaque GrantToken resolved into</text>
  <text x="676" y="250" font-size="11" fill="var(--muted, currentColor)">kernel descriptors before exit</text>

  <!-- Harness join bar -->
  <rect x="24" y="288" width="592" height="38" rx="8" fill="none" stroke="var(--accent, #2563eb)" stroke-dasharray="5 3" stroke-width="1.3"/>
  <text x="320" y="311" font-size="12" font-weight="600" text-anchor="middle" fill="var(--accent, #2563eb)">1 narrow harness join: waitForAgents() over committed tracked tasks (transitions + peer wakes)</text>

  <!-- Connectors -->
  <line x1="248" y1="100" x2="294" y2="100" stroke="var(--fg, currentColor)" stroke-width="1.4" marker-end="url(#arrow)"/>
  <line x1="248" y1="208" x2="294" y2="208" stroke="var(--fg, currentColor)" stroke-width="1.4" marker-end="url(#arrow)"/>
  <line x1="616" y1="142" x2="650" y2="142" stroke="var(--fg, currentColor)" stroke-width="1.4" marker-end="url(#arrow)"/>
  <line x1="136" y1="272" x2="136" y2="286" stroke="var(--accent, #2563eb)" stroke-width="1.3" stroke-dasharray="4 2" marker-end="url(#arrow)"/>
  <line x1="456" y1="286" x2="456" y2="274" stroke="var(--accent, #2563eb)" stroke-width="1.3" stroke-dasharray="4 2" marker-end="url(#arrow)"/>
</svg>

### 1. Extending `SpawnedAgent` (`agent-spawner-binding.d.ts`, `overseer.ts`)

Keep `spawn()`, `spawnCallable()`, `SpawnedAgent.getAgent()`, and `SpawnedAgent.getChatToken()` unchanged. Add four methods on `SpawnedAgent` plus a narrow send-only capability `AgentMessageSender`:

```ts
/** Send-only capability for delivering text messages to one spawned agent. */
export interface AgentMessageSender extends RpcTarget {
  /**
   * Deliver a plain text message to this agent. If the agent is running, it sees the message at
   * its next step boundary. If it is idle, the message wakes it.
   */
  sendMessage(text: string): Promise<void>;
}

export interface SpawnedAgent extends RpcTarget {
  getAgent(): CallableAgent;
  getChatToken(): string;

  /** Deliver a plain text message to this agent. */
  sendMessage(text: string): Promise<void>;

  /**
   * Return a send-only capability for this agent. Pass it to another agent or gadget to allow
   * peer messaging without granting outcome access, approval control, or stop().
   */
  getMessageSender(): Promise<RpcStub<AgentMessageSender>>;

  /** Read the outcome of this handle's assigned task (never reads subsequent human turns). */
  getOutcome(): Promise<SpawnedAgentOutcome>;

  /** Stop this agent if it is running or paused on a decision, discarding queued text messages. */
  stop(): Promise<void>;
}

export type SpawnedAgentOutcome =
  | { status: "running" }
  | { status: "idle"; lastReply?: string }
  | { status: "awaiting_decision"; kind: "webFetch" | "action"; lastReply?: string }
  | { status: "decision_denied"; lastReply?: string }
  | { status: "stopped"; lastReply?: string }
  | { status: "failed"; error: string; lastReply?: string };
```

**Persistence, validation, and task-scoped outcome authority:**

- On Gadget-owned `SpawnedAgentImpl` (`overseer.ts:19529`), `getMessageSender()` takes no arguments and returns a persistent `ctx.restore({ type: "agentMessageSender", ... })` stub. Following `spawnAgentHandle` (`overseer.ts:19579-19586`) and `getWorktreeReplicator` (`worktree-session.ts:574-582`), the argumentless stub-returning method uses `@skipRpcValidation()` so `capnweb-validate` does not wrap the returned stub in a non-persistable `Proxy`; `OverseerImpl.restore()` constructs a concrete `@validateRpc()` `AgentMessageSenderImpl`.
- **Task-scoped `getOutcome()` (never expose subsequent human chat history):** A persistent Gadget-owned `SpawnedAgent` handle must not become a permanent read capability over future unrelated human turns (where a user may open the spawned chat and paste resources outside the original spawner's `#gadgetReach` observer scope, `overseer.ts:13610-13616`, `observer-ledger.ts:365-371`). Before a human starts an unrelated turn on that chat, we freeze the task's complete `SpawnedAgentOutcome` (both `status` and `lastReply`) at that boundary rather than inferring historical status from later live chat metadata. Open design question for Kenton below: whether a reusable Gadget handle should expose a single parameterless `getOutcome()` (for the handle's initial/latest agent-submitted task) or return a task-specific receipt handle from `sendMessage()` / `submit()`.

### 2. Two-phase chat delegation (`env.AGENTS`) and per-invocation staging

Gadget callers and chat callers run the same child-chat engine (extracted from `AgentSpawnerQueueImpl.#createSpawnedChat`), but have two distinct submission and lifetime contracts:

- **Gadget callers (`AgentSpawnerBinding`):** Unchanged immediate durable semantics. `spawnAgent()` creates the chat and returns a persistent `ctx.restore({ type: "spawnedAgent", ... })` handle immediately. `sendMessage()` durably enqueues and resolves immediately with `senderKind: "gadget"`.
- **Workspace chat callers (`env.AGENTS`, execution-scoped and non-persistent):**
  - **Two-phase provisional API** (so mutual peer cycles such as `Billing <-> Ledger` wire cleanly before any lane starts):
    1. `const lane = env.AGENTS.create(title)` allocates a synchronous/execution-local provisional declaration (`ProvisionalAgent`) with `.sender()` returning a provisional peer-sender descriptor (`{ type: "provisionalSender", id }`).
    2. `lane.start({ prompt, grants?: Record<string, GrantToken | ProvisionalSender> })` buffers that lane's initial prompt, explicit resource grants, and directed peer senders.
  - **Per-`executeCode` invocation staging (prevents partial delegations on uncaught exceptions, `overseer.ts:12864-12897`):** `executeCodeMode` collects all provisional `create()` / `start()` / `sendMessage()` records in an **invocation-local buffer**. That invocation buffer transfers into the model-step buffer ONLY if the Dynamic Worker finishes without uncaught exception, timeout, or cancellation; any failure discards the invocation buffer cleanly regardless of `executeCode`'s `"Uncaught exception"` log rendering.
  - **Atomic commit at `commitAgentStep` (#1081):** Single synchronous DO transaction re-validates every grant target, checks that the caller execution was not stopped/deleted mid-step, creates all declared child chats, writes their frozen `bindings` seed (`Record<string, WorkpieceId>`), writes a separate `peerSenders` map on each child's `AiChatAgentContext`, writes starting prompt messages, appends committed unconsumed task entries to the parent chat, and commits the parent's `executeCode` tool call. Synchronously after commit, `#activateClaimedAgent` starts all admitted children concurrently.
  - **Delegation-scoped lifetime and closing `self`:** Chat-originated child chats carry `delegationId` (bound to the parent chat's active delegation) and **omit `self` (`AgentSelfLoopback`)** from `executeCode` (`overseer.ts:12856-12863`) so a chat-spawned worker cannot export a persistent `self` callback or model authority to a Gadget. Existing configured Gadget agents keep `self` unchanged. Stopping or deleting the parent chat cascades `stop()` / deletion to its delegated child chats without marking the root chat permanently stopped.
  - **Durable peer-edge storage & authenticated attribution:** Resolved peer links persist in a dedicated `peerSenders?: Record<string, { targetChatId: number; targetLabel: string; delegationId: string }>` field on `AiChatAgentContext` (distinct from `bindings: Record<string, WorkpieceId>`, `overseer-storage.ts:786-801`). On every child `executeCode` turn, the Overseer mints an execution-bound `AgentMessageSender` loopback for each entry in `peerSenders`, bound on the server side to `(senderChatId = child.chatId, senderLabel = child.title, targetChatId, delegationId)`. When that child calls `await env.billing.sendMessage(text)`, the kernel verifies the active execution matches `senderChatId`, stages the send in the child's invocation -> step buffer, commits it in the child's `commitAgentStep`, and records trustworthy `fromAgent: { chatId: child.chatId, label: child.title }` on the target's delivery.

### 3. Opaque execution-scoped grant tokens (zero cross-isolate object identity)

Because a binding passed through a Dynamic Worker and back over Workers RPC cannot rely on JS object identity (`overseer.ts:9917-9934, 15486-15516`), transferable capabilities use **opaque execution-scoped grant tokens** (plain unguessable strings minted by the Overseer and stored in a per-execution `Map<string, TransferableGrant>` cleared when that `executeCode` run ends):

- `executeCodeMode` mints opaque random `grantTokens` (`Record<bindingName, token>`) for each usable gatekeeper binding in `env` and hands them to `CODE_MODE_HARNESS`, which binds each `env[name]` object to its token in a private closure `WeakMap` inside the Dynamic Worker isolate. Callers pass real capability objects directly (`grants: { CONTEXT: env.CONTEXT, VAULT_CODE: snap, billing: bil.sender() }`) with zero boilerplate and zero cross-isolate object identity assumptions.
- Agent Gadget bindings (`env[gadgetName]` at `overseer.ts:4588-4592`, leaving a Gadget's own bare `env.GADGET` untouched) expose `code: { snapshot(): Promise<{ commitId: string }> }` beside `rpc` and `exports`.
  - Captures the caller-visible version of the Gadget (the caller chat's pinned/provisional branch content if modified on that chat, otherwise mainline head) as an immutable Git commit OID, registering the returned frozen handle in the harness's `WeakMap`.
  - `executeCode` already rejects running when uncommitted file edits exist in the same step (`agent.ts:4378-4387`), preventing dirty-step snapshot races.
- The synchronous `create()` / `start()` / `spawn()` facade runs inside `CODE_MODE_HARNESS` and flushes its declaration batch to `CodeModeDelegatorImpl.submitBatch()` ONLY after `agent(...)` finishes without throwing. While the execution is still live, the Overseer resolves every `grantToken` into an immutable kernel-owned `ResolvedGrantDescriptor` (`{ kind: "gatekeeper", gatekeeperId }` or `{ kind: "codeSnapshot", gadgetId, gadgetTitle, commitId }`), storing only validated descriptors in `#stagedDelegations`. At `commitAgentStep`, the Overseer re-validates target existence directly from those descriptors and:
  - Re-mints gatekeeper grants into the child's frozen `bindings` (with the child's own `executionId` on every child turn),
  - Mounts `CodeSnapshotGrant` entries as read-only worktrees carrying `{ snapshotOfGadgetId, commitId }` provenance (so reviewers use normal `readFile`/`grep` with zero live Gadget RPC authority, and PR #1403's review verifier can credit read-only snapshot inspection through trustworthy provenance without restoring unscoped `executeCode` stdout credit).
- **Parallel builds (existing `createWorktree` + `env.GIT`):** Workers create a private worktree via `createWorktree` (#570, #1136), write their module, commit it in a subsequent step, and report the commit OID in their reply. The parent reads each module via `(await env.GIT.newWorktree(oid)).readFile(path)` and writes reviewed code into its target Gadget.

### 4. Unified `PendingAgentCallRecord` queue and single admission rule

Preserve existing stored RPC records in `storage.pendingAgentCalls` (`overseer-storage.ts:1026-1034`) **verbatim**, using the exact same `chatKey(entry.chatId, entry.callId)` primary key (`overseer-storage.ts:2000-2006`) for both variants:

```ts
type PendingAgentCallRecord =
  | {
      // Existing RPC call (kind omitted or "rpc"), existing stored fields verbatim:
      kind?: "rpc";
      chatId: number;
      callId: number;                   // from nextAgentCallId; primary key is chatKey(chatId, callId)
      methodName: string;
      args: unknown[];
      argsSummary: string;
      initiatorUserId: string;          // hex durable object ID of user DO
      initiatorModelId: string | null;  // null when the spawner has no model (append-only, no inference)
    }
  | {
      kind: "text";
      chatId: number;
      callId: number;                   // from nextAgentCallId; primary key is chatKey(chatId, callId)
      text: string;
      senderKind: "agent" | "gadget";
      senderChatId?: number;            // present only for server-authenticated agent peerSenders
      senderLabel: string;
      delegationId?: string;
      initiatorUserId: string;          // hex durable object ID of user DO
      initiatorModelId: string | null;  // null when no model (append-only, no inference)
    };
```

**Explicit queue consumers:**
- **Mid-turn step boundary (`agent.ts`, alongside `takeSteers`):** Drains `kind: "text"` entries for the running chat, appends each as `type: "message"` with `steered: true` (reusing the exact non-boundary marker recognized by `agent-compaction.ts:90-119`, `overseer.ts:12974-12982`, and `api.ts:7967-7973` so decision searches and URL approvals are never reset), `author: { type: "gadget", id: initiatorProfileId, name: senderLabel }`, and `fromAgent: { chatId: senderChatId, label: senderLabel }`. One shared formatter renders `[Message from <label>]:\n<text>` for both live step delivery and replay. Human `queuedSteers` (#809) is untouched.
- **Single idle/recovery admission rule (`#advanceChatQueue`, shared by turn teardown, constructor recovery, alarm handler, and message-preparation release):**
  1. Pending human decision resumption (`resumeAgentAfterDecision`) ALWAYS takes priority over draining `pendingAgentCalls` (`overseer.ts:1530-1538, 13024-13061`).
  2. If the chat is active, paused (`activeAgents` row present / awaiting decision), or preparing a human message (`isPreparingChatMessage`), entries are **parked** (not runnable); the DO alarm stays armed ONLY for chats with runnable entries or active turns.
  3. On `stop()` or user decision denial, discard queued `kind: "text"` entries for that stopped/denied turn so a stopped or user-denied agent never immediately auto-restarts.
  4. Preserve existing `initiatorModelId === null` behavior (append messages without starting inference) and existing RPC batching behavior for `kind?: "rpc"`.
  5. When truly idle and runnable with a non-null model, atomically drain runnable entries (appending `kind: "text"` as ordinary prompt messages without `steered: true`), write the durable `activeAgents` row + `meta.activeAgent`, and activate synchronously via a shared `#activateClaimedAgent(record)` helper (`#registerRunningAgent` + `#getLiveChat` + `#resumeAgent`, matching `overseer.ts:13056-13061`).
- **Admin inspection (`admin-access.ts:513-525`):** Handle `kind: "text"` explicitly alongside `kind?: "rpc"` and redact `text` under `"metadata"` level just like `argsSummary`.
- **Approval policy (`#autoApprovable` at `overseer.ts:7447`):** Reject automatic external actions ONLY for chat-originated spawned runs (`delegationId !== undefined`), leaving existing configured Gadget spawners unchanged.

### 5. One narrow harness join: `waitForAgents`

Waiting on spawned tasks belongs in the agent harness, not inside `executeCode`:

- At `commitAgentStep`, every chat-originated spawn appends a durable tracked task entry `{ chatId, token, title, taskStartSeq, delegationId, lastObserved?: { sequence: number; disposition: SpawnedAgentOutcome["status"] } }` to `chatContext.pendingSpawnedTasks`.
- **Consume outcome transitions, not the task handle itself:** Pausing on `awaiting_decision` (which later resumes on user approval) or going briefly `idle` before a peer challenge wakes the worker again must NOT drop the task reference. `waitForAgents` advances `lastObserved = { sequence, disposition }` inside `commitAgentStep` (buffered privately, never leaked onto public `AiToolCall` outputs) while keeping the task tracked for subsequent transitions until the delegation finishes.
- `waitForAgents({ tokens?: string[], mode?: "any" | "all" })`:
  - Rejects waiting on unpublished spawns/sends buffered earlier in the same model step (preventing same-step deadlock, `agent.ts:4673-4689`).
  - Subscribes to chat metadata, decision, text-delivery, and abort signals BEFORE checking state (reusing `waitForAgentIdle` at `overseer.ts:8045`).
  - No arbitrary server timeout (#948): wakes on any new transition (`idle`, `awaiting_decision`, `decision_denied`, `stopped`, `failed`), when a `kind: "text"` peer message arrives for the caller, or when the user steers or clicks Stop. For `mode: "all"`, requires every selected task to be currently settled with **no runnable `pendingAgentCalls` remaining** (so a peer challenge queued for Billing keeps `mode: "all"` waiting until Billing processes it).
  - Returns `{ reason, agents: [{ token, title, status, lastReply?, error? }] }` (without duplicating inbound peer text bodies, which drain once at the step boundary).
- Gadgets never touch `waitForAgents`; they use `SpawnedAgent.getOutcome()` or persistent callbacks on `SpawnedAgent.getAgent()`.

## End-to-end walkthrough: `Gateway -> Billing <-> Ledger` (including crash and exception paths)

1. **Parent step 1 (`executeCode`):**
   ```ts
   const gw = env.AGENTS.create("Gateway");
   const bil = env.AGENTS.create("Billing");
   const led = env.AGENTS.create("Ledger");

   gw.start({
     prompt: "Read lane-gateway-dossier only. Send prefix and stripped header to billing, retry cap to ledger.",
     grants: { CONTEXT: env.CONTEXT, billing: bil.sender(), ledger: led.sender() },
   });
   bil.start({
     prompt: "Read lane-billing-dossier only. Use Gateway findings, pass batch/invoices/gross to ledger, revise net refund on any credit note from ledger.",
     grants: { CONTEXT: env.CONTEXT, ledger: led.sender() },
   });
   led.start({
     prompt: "Read lane-ledger-dossier only. Cross-check Billing and Gateway findings, send any offsetting credit note to billing.",
     grants: { CONTEXT: env.CONTEXT, billing: bil.sender() },
   });
   ```
   - **Exception before `executeCode` ends:** If the script throws after `gw.start(...)` before `led.start(...)`, `executeCodeMode` discards its invocation-local buffer. Zero chats are created and nothing enters the step buffer.
   - **DO reset before `commitAgentStep`:** Zero child chats or `pendingAgentCalls` exist in storage; `#resumeAgent` replays from before step 1 with zero orphaned chats or duplicate work.
2. **Parent `commitAgentStep`:** Single synchronous DO transaction re-validates `ctxGrant`, allocates `gw.chatId`, `bil.chatId`, `led.chatId` with `parentChatId = parent.chatId` and `delegationId`, writes frozen `bindings` (`CONTEXT`), writes authenticated `peerSenders` on all three (`gw -> {billing, ledger}`, `bil -> {ledger}`, `led -> {billing}`), writes starting prompts, appends all three to Parent's `pendingSpawnedTasks`, and commits Parent's `executeCode` tool call. Synchronously after commit, `#activateClaimedAgent` launches all three concurrently.
3. **Parent step 2 (`waitForAgents({ mode: "all" })`):** Parent subscribes and waits cleanly while all three lanes run concurrently.
4. **Mid-run bidirectional peer exchange:**
   - `Gateway` calls `await env.billing.sendMessage("corr-9b4e stripped X-Billing-Shard")` and `await env.ledger.sendMessage("max_retries=3")` inside `executeCode`. On Gateway's `commitAgentStep`, both commit to `storage.pendingAgentCalls` (`kind: "text"`, `senderChatId = gw.chatId`).
   - At Billing's next step boundary, `agent.ts` drains the text entry and appends `type: "message"` (`steered: true`, `fromAgent: { chatId: gw.chatId, label: "Gateway" }`). Billing sends its batch/gross figure to `env.ledger.sendMessage(...)`.
   - `Ledger` finds `CRN-3302` (`$630.00`) and calls `await env.billing.sendMessage(...)`. If Billing is still running, it receives the challenge at its next step boundary (`steered: true`); if Billing already went idle, `#advanceChatQueue` wakes Billing cleanly (`steered` omitted) so Billing revises its final net refund to `$4,190.50`.
5. **Settlement:** All three lanes settle to `idle`. Parent's `waitForAgents` wakes, returns all three task-scoped outcomes, and advances its private consumption watermark atomically inside Parent's `commitAgentStep`.

## UI and run classification

- **Token resolution & navigation:** Chat-spawned runs set `parentChatId` and a `chatToken`, resolving opaque tokens to numeric `chatId` via existing lookup before navigating to `?agent=<chatId>` in `GadgetEditor.tsx:1418-1449` or the run view in `workshop-frontend-experimental/src/aside/agentChat.ts:13-17`. They participate cleanly in `listChats()` while keeping participation-based notifications (#1112) as the default rule.
- **Parent chat cards:** Render compact Kumo status cards for `waitForAgents` / spawned-chat tokens in the parent chat (clickable to open the child's overlay and Back button, #1148/#1394) plus `From <label>` attribution badges on `fromAgent` messages.

## Design choices locked in this implementation

1. **Task-scoped `SpawnedAgent.getOutcome()`:** Parameterless `getOutcome()` anchored to `lastAutomatedTaskSeq`, freezing the complete `{ status, lastReply }` outcome before any human takes over the chat (`sendChatMessage`) so earlier Gadget handles never read subsequent human turns.
2. **Zero-boilerplate grant passing:** Private `WeakMap` inside `CODE_MODE_HARNESS` maps `env[name]` objects and `env.<NAME>.code.snapshot()` handles directly to opaque execution-scoped grant tokens so callers write `grants: { CONTEXT: env.CONTEXT, VAULT_CODE: snap, billing: bil.sender() }` without string names or extra `.createGrant()` calls.
3. **Chat-spawned run visibility:** Indexed under `parent:<parentChatId>` (excluded from top-level Chats and Gadget Agents tab, included in unfiltered `listChats()` and `listChats({ parentChatId })`), surfaced in the parent chat via compact Kumo cards linking to the existing `?agent=<chatId>` overlay.

## Known gaps deferred on purpose

- **Revoking granted capabilities from a running spawned agent:** waits on runtime revocable membranes (#1081, #1362).
- **Arbitrary concurrency or depth caps:** omitted by default (#659, #817, #1175).
- **`askForHelp` urgent notifications (#650):** orthogonal and left for a separate follow-up.
- **Model-tier selection (fast scout vs strong builder):** chat-spawned agents inherit the parent's model initially; optional model override stays additive later.

## Implementation commits (single PR stacked on PR #1403)

1. **Commit 1 (Kernel & Shared API):** `workshop-shared/src/api.ts`, `agent-spawner-binding.d.ts`, `overseer-storage.ts`, `overseer.ts`, `agent.ts`, `agent-tracing.ts`, `admin-access.ts`. Unit tests and local `workerd` integration tests proving simultaneous scripted turns, two-phase `create()`/`start()` + per-invocation rollback on exception + DO crash before `commitAgentStep`, opaque execution-scoped grant tokens, persistent Gadget `getMessageSender()` across workspace restart, task-scoped `getOutcome()` isolation from subsequent human turns, omitted `self` on chat-delegated workers, `sendMessage` mid-turn `steered: true` delivery + idle wake, decision priority over parked calls, `env.<NAME>.code.snapshot()` on provisional and committed Gadgets, worktree build via `env.GIT.newWorktree(oid)`, `waitForAgents` same-step guard + fast-worker retention, and cascading Stop/delete.
2. **Commit 2 (UI):** Token resolution for chat-spawned runs in classic (`GadgetEditor.tsx`) and experimental (`agentChat.ts`), compact Kumo status cards linking to the existing `?agent=` overlay, and `fromAgent` badges. Planned verification: full-size inspection in desktop + phone, light + dark, with screenshots attached to the PR body.
3. **Commit 3 (Eval alignment):** Update `packages/workshop-evals/evals/subagents.ts` and `subagent-parallel-review.eval.ts` to recognize `fromAgent.chatId` directly on peer deliveries, `awaitingDecision` exclusion, and `snapshotOfGadgetId` provenance on read-only review worktrees, then run all 4 PR #1403 evals.
