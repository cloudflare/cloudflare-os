# Google Chat Bot

A Google Chat bot. It answers @mentions, and on an Always listening connection it also reads the
rest of the conversation and joins in when its rules say so. Its page has five tabs: Studio and
Listening for the settings, Activity for the last 100 messages, Test for a simulator that posts
nothing, and Setup. It opens on Setup until the bot is registered, and on Studio from then on. The
bar pauses and resumes the bot, and every tab says so while it is paused. Activity counts the
messages logged since it was last open.

## Files

- `server.js`: the `Gadget` Durable Object. It handles deliveries, calls the model, posts replies,
  and stores the settings and the log.
- `client.js`: the page. It is built once and updated from the state the server sends on every
  change.

## Bindings

- `GOOGLE_CHAT_BOT`: a Google Chat Bot connection (`ChatSpace`) to one space or direct message.
  @mention or Always listening is chosen there, when it is connected, not in this gadget.
  `getMetadata()` describes the connection as `bot`: `connectionId`, which another connection never
  shares, even one to the same conversation; `appName`, the Google Chat app people @mention;
  `botName`, which signs the replies; `slug`, which addresses this bot when written `slug:`, after
  the @mention in a room or directly in a direct message; and `listenAll`, left out for a direct
  message.
- `LLM`: a language model, `run({ systemPrompt, prompt })`. It writes the replies and runs the
  optional AI check on overheard messages.

## RPC methods

| Method | What it does |
| --- | --- |
| `getState()` | The settings, the setup state, and the log's revision, which counts from 0 at each start, as known so far: `setup.space` is null, with no hook, log or Team notes, until Google has said which conversation is connected. |
| `updateConfig(patch, expectedSpaceId?, expectedInstructions?)` | Changes settings and returns them as stored; numbers and text are held to their limits. `{ listening: {...} }` is merged. Given `expectedSpaceId`, a conversation's id or `null` for none, it refuses a patch with `knowledge` unless that is what is connected; it refuses any `knowledge` while Google cannot say which is. Given `expectedInstructions`, it changes nothing unless those are the instructions stored, which is how the page's templates and their Undo spare newer ones. |
| `ensureHook()` | Registers the Chat hook, which starts switched off, unless one is registered. The page calls it by itself when a connection has none. |
| `setupHook()` | Registers the Chat hook even if there is one, which adds another; see below for switching over. |
| `refreshSpaceMetadata()` | Reads the conversation's name from Google again. |
| `testMessage({ text, mode, inThread, threadContext? })` | Runs a message (`mode`: `mention` or `overheard`) through the same rules and model, and posts nothing. With `inThread`, `threadContext` (up to 1,000 characters) stands in for an earlier message of the thread, unless `includeThreadContext` is off. |
| `getActivityPage(page = 1, pageSize = 10, filter = "all")` | A page of the log, newest first. `filter` is `all`, `replied`, `ignored` or `error`, and anything else counts as `all`. `total` and `totalPages` are for the filter, and `counts` has the size of each. Empty while Google cannot say which conversation is connected. |
| `clearActivity(expectedSpaceId?)` | Empties the connected conversation's log. Given `expectedSpaceId`, a conversation's id or `null` for none, it refuses unless that is what is connected. |
| `subscribe(subscriber)` | Calls `subscriber.stateChanged(state)` now and on every change. Returns a lease: dispose it to stop. |

Every change reaches the subscribers. The other methods that change something return nothing: read
the result with `getState()`.

## Settings worth knowing

- `listening.mode` (`"keywords"`): which messages that don't @mention the bot it answers. `"ai"` and
  `"keywords_or_ai"` ask the model about the messages that get past the other checks.
- `instructions`: who the bot is, and how long its replies are: without a word on that, they are kept
  short. The page's templates (`TEMPLATES`) only fill this in, and nothing records which was used.
- `paused` (`false`): whatever arrives while it is `true` is logged as ignored ("Bot is paused") and
  marked as seen, with no call to the model, and is not answered later either. A reply still being
  written is dropped, even if the model fails or the bot is resumed meanwhile. One already queued is
  not taken back, and Google Chat may still show "Thinking..." for an @mention or a direct message,
  as the connection posts that before the bot hears of it. A send already started is not canceled,
  and if it fails after the pause, it is logged as an error and not retried. If the conversation
  cannot be checked while paused, the message is dropped unlogged, as a retry might be answered.
  `testMessage()` still works.
- `knowledge` (`""`, up to 8,000 characters): the Team notes, which go into the prompt of every
  reply apart from the instructions. Replies are posted to the linked conversation, so put in only
  what is safe to share with everyone who can read it, not just those who may prompt the bot.
  Each conversation has its own. Those written while none was connected show in any new one, and
  belong to the first for which a message or its notes are stored. The AI check does not read them.

## What is stored

The settings are the same whatever is connected. The rest is kept apart, so that connecting something
else for a while, as in a draft that is then discarded, loses nothing and shows nothing of it to
other people:

- `room:<conversation id>`: the Team notes, the activity log, the times of unprompted replies, and
  the ids of handled messages. Another connection to the same conversation goes on with them.
- `hook:<connection id>`: the hook's registration, and when it last delivered a message.

Nothing stored says which conversation is connected, as a draft may have been the last to run. So
after each start none of this is read, shown or changed until `#verifySpace()` has asked Google. The
other settings work meanwhile. Storage is synchronous (`ctx.storage.kv`): load a record and put it to
use with no `await` in between.

## The hook

`setupHook()` and `ensureHook()` pass `await this.ctx.restore({ type: "chat-hook", registrationId })` to
`GOOGLE_CHAT_BOT.subscribeNewMessages()`. The hook starts disabled: the user turns it on in
Automations. For each message, the Workshop then calls the gadget's `[restore]()` method, which
returns the `ChatBotHook` whose `receiveMessage()` runs the private `#handleIncoming()`.

- Never register the hook, or call `ctx.restore()`, in the constructor, in `[restore]()` or in
  `receiveMessage()`. Those run on every wake-up.
- Register only through `setupHook()` or `ensureHook()`. They record the registration's id for the
  connection, and deliveries with any other are dropped without a trace. Calls to either that overlap
  share one registration, so several open pages add one hook. Both fail, and register nothing, while
  `getMetadata()` cannot say what is connected.
- A hook registered again on the same connection has the same id, so the bot answers through
  either. A connection takes only one enabled hook at a time. To switch over, disable the old hook in
  Automations, enable the new one, then delete the old one.
- A hook outlives its connection: replacing the connection leaves its hook on in Automations until
  the user disables or deletes it. The Workshop restarts the gadget when the connection is replaced,
  so the first delivery or opened page after each start checks `getMetadata()`. On another connection,
  even to the same conversation in the same mode, the bot drops what the old hook delivers, and the
  page registers a new one when it is next open. If the old connection comes back, so does its hook.
  If the check fails, a delivery throws and is retried.
- Keep `#handleIncoming()` private: anyone using the gadget can call its public methods.
- A delivery that throws is retried, up to eight times, and a message may arrive twice. A message is
  marked as seen only once it was answered or ignored on purpose, which pausing the bot does to those
  whose reply is not queued yet. Keep it that way: marking it earlier loses messages, and swallowing
  the error loses the retry.
- Never put an error's text in a chat reply. Nor log, store or show what a model call or a post threw:
  a provider's error can quote the conversation. Throw a fixed summary instead, as `#ask()` does.
- Everything written in the chat, names included, goes into a prompt through `dataBlock()`, as JSON.
- `info.prompt` is set only when someone addressed the bot. Always answer those. For any other
  message, `evaluateOverheard()` runs first, so that most of them never reach a model.
- Reply with `message.reply()` when `info.threadId` is set, and `conversation.post()` otherwise.
- A reply follows the workspace's approval policy, so one logged as `replied` ("Reply queued") may
  still be waiting for approval.
- Nothing tells the gadget that its hook was switched off. "Last message" on the page means only that
  a message has arrived since the hook was last registered.

## Extending it

- **Facts it should know**: put them in the Team notes (`knowledge`), or bind a source such as a
  Google Doc and add what it returns to the prompt in `#write()`.
- **Tools and several steps**: hand off to an `agentSpawner` in `#handle()`, after the pause and
  listening checks, in place of `#write()` and posting. Keep `#write()` model-only: `testMessage()`
  shares it, and must never queue a real Google Chat post. Give the spawner the same Google Chat Bot
  connection. Call the agent with plain data (`{ messageId, threadId, question }`), and await that
  call, which returns once it is queued. The agent answers with
  `(await env.GOOGLE_CHAT_BOT.getMessage(messageId)).message.reply(...)` when there is a `threadId`,
  or `env.GOOGLE_CHAT_BOT.post(...)`. Keep `LLM` for the AI check too: a busy room can send hundreds
  of messages a day, so never start an agent for each one.
- **Richer cards**: `formatReply()` builds the card options. Chat also takes `fields`, `links` and
  `details` there.
- **Scheduled posts**: use a Durable Object alarm and `this.env.GOOGLE_CHAT_BOT.post()`.
- **Multiple rooms**: this template binds one conversation (`GOOGLE_CHAT_BOT`) so rooms do not share
  taint, approval state, or Team notes. If the user asks to connect a second room with the same
  audience, add another Google Chat Bot binding, register a separate hook via
  `this.ctx.restore({ type: "chat-hook", registrationId, binding })`, and hold a `#room` and a
  `#hook` for each binding: storage already keeps them apart. Have the page say which room's Team
  notes and activity it shows.
