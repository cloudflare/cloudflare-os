// Stand-in for the `capnweb` module, which a gadget client gets from the iframe's import map.
//
// A client that serves its UI as an `RpcTarget` or holds an `RpcStub` cannot be imported under
// plain vitest without it. The classes carry what `types/capnweb.d.ts` declares and no more, so
// that `import` and `extends` resolve and a test can see a stub disposed or break it; anything that
// needs a real RPC session belongs in a browser test.
//
// Spelled without parameter properties, like `cloudflare-workers.ts`, because
// `tsconfig.node.json` checks this directory under `erasableSyntaxOnly`.

// oxlint-disable-next-line typescript/no-extraneous-class -- empty on purpose: only so `extends` resolves
export class RpcTarget {}

export class RpcStub<T = unknown> {
  readonly target: T;
  /** The `onRpcBroken` callbacks, for a test to call. */
  readonly brokenCallbacks: Array<(error: unknown) => void> = [];
  disposed = false;
  constructor(target: T) {
    this.target = target;
  }

  dup(): RpcStub<T> {
    return new RpcStub(this.target);
  }

  onRpcBroken(callback: (error: unknown) => void): void {
    this.brokenCallbacks.push(callback);
  }

  [Symbol.dispose](): void {
    this.disposed = true;
  }
}
