import { liveRunOf, type LiveRun, type RunChat } from './gadgetCrew'

/** A chat's session, as far as a run is watched through it. */
export type RunSession = { subscribe: (listener: () => void) => () => void; getSnapshot: () => RunChat }

/** The live chats (`ChatSessions`), as far as runs are watched through them. */
export type RunSessions<Session extends RunSession = RunSession> = {
  get(workspaceId: string, chatId: number): Session
  hold(session: Session): () => void
}

const NONE: ReadonlyMap<number, LiveRun> = new Map()

/**
 * The runs of one workspace that are watched while they work, by their chats, each as far as its
 * conversation says (`liveRunOf`). A run is watched through its chat's session, held for as long
 * as it is wanted and no longer, so that one still wanted when the others change keeps its
 * connection. Observable: `subscribe` and `getSnapshot`, whose map is the same until what a run
 * says changes.
 */
export class LiveRuns<Session extends RunSession = RunSession> {
  #watched = new Map<number, () => void>()
  #runs = NONE
  #listeners = new Set<() => void>()

  constructor(private readonly sessions: RunSessions<Session>, private readonly workspaceId: string) {}

  /** Watches the runs of these chats and no others. */
  watch(chatIds: readonly number[]) {
    const wanted = new Set(chatIds)
    for (const [chatId, release] of this.#watched) {
      if (wanted.has(chatId)) continue
      release()
      this.#watched.delete(chatId)
      this.#set(chatId, undefined)
    }
    for (const chatId of wanted) {
      if (this.#watched.has(chatId)) continue
      const session = this.sessions.get(this.workspaceId, chatId)
      const read = () => this.#set(chatId, liveRunOf(session.getSnapshot(), this.#runs.get(chatId)))
      const unsubscribe = session.subscribe(read)
      const release = this.sessions.hold(session)
      this.#watched.set(chatId, () => {
        unsubscribe()
        release()
      })
      read()
    }
  }

  /** Lets every run go. */
  stop() {
    this.watch([])
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot = () => this.#runs

  #set(chatId: number, run: LiveRun | undefined) {
    if (this.#runs.get(chatId) === run) return
    const runs = new Map(this.#runs)
    if (run) runs.set(chatId, run)
    else runs.delete(chatId)
    this.#runs = runs.size ? runs : NONE
    for (const listener of this.#listeners) listener()
  }
}
