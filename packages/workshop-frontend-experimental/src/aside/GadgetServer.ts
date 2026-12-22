import { RpcTarget } from 'capnweb'

// A server side a restart cut off is connected to again as its page next calls: at once the first
// time, and after these, doubling, where the new one is cut off again within `quiet` of being
// connected. Cut off that soon, something else is running the gadget another way (an agent in
// another chat, say) and each connection restarts it for the other, so waiting leaves the other
// the time to finish.
const RESTART_RETRY = { first: 1000, most: 10_000, quiet: 30_000 }

/**
 * Whether `error` is what the kernel fails a gadget's calls with as it restarts the gadget (its
 * `gadgetRestartError`), which it does to run it for another chat, among other things. The gadget
 * is fine, but the stub the calls were made on reaches nothing from then on, and is never told.
 */
const isGadgetRestart = (error: unknown) => error instanceof Error && 'gadgetRestart' in error && error.gadgetRestart === true

/**
 * A gadget's server side, as one page calls it: `target` is the page's `gadget`, and each call on
 * it goes to the stub connected then, so that a new one takes the place of one a restart cut off
 * (`sent`) while the page stays as it is. One is connected only as the page calls, since connecting
 * restarts the gadget for whatever else is running it, which a page nobody is using has no call to
 * do, and only while `mayConnect` allows.
 */
export class GadgetServer<Stub extends Disposable> {
  #stub: Stub
  #cutOff = false
  #notBefore = 0
  #wait = 0
  #connectedAgainAt = -Infinity

  constructor(
    private readonly connect: () => Stub,
    private readonly mayConnect: () => boolean = () => true,
  ) {
    this.#stub = connect()
  }

  /** The stub connected now. */
  get stub() {
    return this.#stub
  }

  /** What the page calls as the gadget: each property is the connected stub's, read as the page calls it. */
  readonly target: RpcTarget = new Proxy(new RpcTarget(), {
    get: (target, property, receiver) => (typeof property === 'symbol' || property in target ? Reflect.get(target, property, receiver) : Reflect.get(this.#current(), property)),
  })

  /** An error is on its way to the page: one a restart marked says the stub was cut off. */
  sent(error: unknown) {
    if (this.#cutOff || !isGadgetRestart(error)) return
    const now = Date.now()
    this.#wait = now - this.#connectedAgainAt < RESTART_RETRY.quiet ? Math.min(this.#wait ? this.#wait * 2 : RESTART_RETRY.first, RESTART_RETRY.most) : 0
    this.#notBefore = now + this.#wait
    this.#cutOff = true
  }

  #current() {
    if (this.#cutOff && Date.now() >= this.#notBefore && this.mayConnect()) {
      this.#cutOff = false
      this.#connectedAgainAt = Date.now()
      this.#stub[Symbol.dispose]()
      this.#stub = this.connect()
    }
    return this.#stub
  }

  [Symbol.dispose]() {
    this.#stub[Symbol.dispose]()
  }
}
