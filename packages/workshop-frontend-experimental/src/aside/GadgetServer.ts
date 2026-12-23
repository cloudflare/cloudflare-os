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
 * made on was cut off, and so does such an error the page is sent that no call's failing gave
 * (`sent`). Connecting restarts the gadget for whatever else is running it, such as an agent in
 * another chat, so one is connected only as the page calls while someone is using it (`used`): a
 * page left open may call on its own. And never for a page about to be replaced (`retire`).
 */
export class GadgetServer<Stub extends Disposable> {
  #stub: Stub
  // How many calls the page has made on the stub connected now.
  #calls = 0
  // The restart errors that calls' own failing gave, each already put to the stub it was made on.
  #heard = new WeakSet<object>()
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

  /**
   * An error is on its way to the page. A restart's that no call's failing gave came of something
   * the page did with a call's result, such as reading one field of it, which the call itself
   * never hears of: the stub that call was made on was cut off. That is the one connected now,
   * unless the page has not called it yet, which leaves one already replaced.
   */
  sent(error: unknown) {
    if (isGadgetRestart(error) && !this.#heard.has(error as object) && this.#calls > 0) this.#cut()
  }

  // The call's result is returned as it is, for the page to pipeline on, and its failing heard
  // beside it.
  #call(method: string, args: unknown[]) {
    const stub = this.#current()
    this.#calls++
    const result: unknown = Reflect.apply(Reflect.get(stub, method) as (...args: unknown[]) => unknown, stub, args)
    ;(result as Partial<Breakable> | null)?.onRpcBroken?.((error) => {
      if (!isGadgetRestart(error)) return
      this.#heard.add(error as object)
      // One already replaced is done with, whatever its calls still in flight come to.
      if (stub === this.#stub) this.#cut()
    })
    return result
  }

  #cut() {
    if (this.#cutOff) return
    const now = Date.now()
    this.#wait = now - this.#connectedAgainAt < RESTART_RETRY.quiet ? Math.min(this.#wait ? this.#wait * 2 : RESTART_RETRY.first, RESTART_RETRY.most) : 0
    this.#notBefore = now + this.#wait
    this.#cutOff = true
  }

  #current() {
    const now = Date.now()
    if (this.#cutOff && !this.#retired && now >= this.#notBefore && now - this.#usedAt < IN_USE) {
      this.#cutOff = false
      this.#calls = 0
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
