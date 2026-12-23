import { RpcSession, RpcStub, RpcTarget } from 'capnweb'

// One way along a line in memory: what was sent down it, in order, for whoever waits at its end.
class Way {
  #sent: string[] = []
  #waiting: { resolve: (message: string) => void; reject: (reason: unknown) => void } | undefined
  #closed: { reason: unknown } | undefined

  send = (message: string) => {
    const waiting = this.#waiting
    this.#waiting = undefined
    if (waiting) waiting.resolve(message)
    else this.#sent.push(message)
  }

  receive = () => {
    const next = this.#sent.shift()
    if (next !== undefined) return Promise.resolve(next)
    if (this.#closed) return Promise.reject(this.#closed.reason)
    return new Promise<string>((resolve, reject) => {
      this.#waiting = { resolve, reject }
    })
  }

  close = (reason: unknown) => {
    this.#closed = { reason }
    this.#waiting?.reject(reason)
    this.#waiting = undefined
  }
}

/**
 * `target` behind a session of its own, in memory. Cap'n Web says which errors a session sends, but
 * not which stub's call gave them, so a stub whose errors are to be told from another's is reached
 * through a session that carries nothing else: `sent` hears each error that comes out of it,
 * whatever its caller did to get it, whether a call or a read of one field of a call's result. A
 * call on the stub returned goes to `target` as it would have, pipelined and all, and disposing
 * that stub ends the session.
 */
export const relayed = (target: unknown, sent: (error: Error) => void): Disposable & object => {
  const [out, back] = [new Way(), new Way()]
  const serving = new RpcSession({ send: back.send, receive: out.receive, abort: back.close }, target, { onSendError: sent })
  const calling = new RpcSession({ send: out.send, receive: back.receive, abort: out.close })
  void serving
  return calling.getRemoteMain() as unknown as Disposable & object
}

// Hands over what it was given, when asked through a stub: the call's result is then a stub too.
class Door extends RpcTarget {
  readonly #behind: unknown

  constructor(behind: unknown) {
    super()
    this.#behind = behind
  }

  open() {
    return this.#behind
  }
}

/**
 * `promise`, for a stub still to come, as a stub in its own right: calls made on it wait for the
 * one it resolves to, and then go to it as they would have, pipelined and all. They fail as it
 * does, if it never comes.
 */
export const later = (promise: Promise<unknown>): unknown => (new RpcStub(new Door(promise)) as unknown as { open(): unknown }).open()
