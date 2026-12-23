import { RpcTarget } from 'capnweb'

// A server side a restart cut off is connected to again as its page next calls, while someone is
// using the page: at once the first time, and after these, doubling, where the new one is cut off
// again within `quiet` of being connected. Cut off that soon, something else is running the gadget
// another way (an agent in another chat, say) and each connection restarts it for the other, so
// waiting leaves the other the time to finish.
const RESTART_RETRY = { first: 1000, most: 10_000, quiet: 30_000 }
// How long after a press of the pointer or a key in the page someone is taken to be using it.
const IN_USE = 10_000

/** A stub, or a call's result, which says when it fails or what it reaches can no longer be reached. */
type Breakable = { onRpcBroken(callback: (error: unknown) => void): void }

/**
 * Whether `error` is what the kernel fails a gadget's calls with as it restarts the gadget (its
 * `gadgetRestartError`), which it does to run it for another chat, among other things. The gadget
 * is fine, but the stub the calls were made on reaches nothing from then on, and is never told.
 */
const isGadgetRestart = (error: unknown) => error instanceof Error && 'gadgetRestart' in error && error.gadgetRestart === true

/**
 * A gadget's server side, as one page calls it: `target` is the page's `gadget`, and each call on
 * it is made on the stub connected then, so that a new one takes the place of one a restart cut
 * off while the page stays as it is. A call that fails as a restart fails it says the stub it was
 * made on was cut off. Connecting restarts the gadget for whatever else is running it, such as an
 * agent in another chat, so one is connected only as the page calls while someone is using it
 * (`used`): a page left open may call on its own. And never for a page about to be replaced
 * (`retire`).
 */
export class GadgetServer<Stub extends Disposable> {
  #stub: Stub
  #cutOff = false
  #retired = false
  #usedAt = -Infinity
  #notBefore = 0
  #wait = 0
  #connectedAgainAt = -Infinity

  constructor(private readonly connect: () => Stub) {
    this.#stub = connect()
  }

  /** The stub connected now. */
  get stub() {
    return this.#stub
  }

  /** What the page calls as the gadget: each of its properties is a method, as the backend takes a gadget's to be. */
  readonly target: RpcTarget = new Proxy(new RpcTarget(), {
    get: (target, property, receiver) => (typeof property === 'symbol' || property in target ? Reflect.get(target, property, receiver) : (...args: unknown[]) => this.#call(property, args)),
  })

  /** Someone used the page: a press of the pointer, or of a key. */
  used() {
    this.#usedAt = Date.now()
  }

  /**
   * The page is about to be replaced, as when its code changed: the new one connects for itself,
   * and this one is left with the stub it has, rather than calling code it was not written for.
   */
  retire() {
    this.#retired = true
  }

  // The call's result is returned as it is, for the page to pipeline on, and its failing heard
  // beside it.
  #call(method: string, args: unknown[]) {
    const stub = this.#current()
    const result: unknown = Reflect.apply(Reflect.get(stub, method) as (...args: unknown[]) => unknown, stub, args)
    ;(result as Partial<Breakable> | null)?.onRpcBroken?.((error) => {
      // One already replaced is done with, whatever its calls still in flight come to.
      if (stub !== this.#stub || this.#cutOff || !isGadgetRestart(error)) return
      const now = Date.now()
      this.#wait = now - this.#connectedAgainAt < RESTART_RETRY.quiet ? Math.min(this.#wait ? this.#wait * 2 : RESTART_RETRY.first, RESTART_RETRY.most) : 0
      this.#notBefore = now + this.#wait
      this.#cutOff = true
    })
    return result
  }

  #current() {
    const now = Date.now()
    if (this.#cutOff && !this.#retired && now >= this.#notBefore && now - this.#usedAt < IN_USE) {
      this.#cutOff = false
      this.#connectedAgainAt = now
      this.#stub[Symbol.dispose]()
      this.#stub = this.connect()
    }
    return this.#stub
  }

  [Symbol.dispose]() {
    this.#retired = true
    this.#stub[Symbol.dispose]()
  }
}
