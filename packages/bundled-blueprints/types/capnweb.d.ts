// The slice of `capnweb` a gadget client may import: the iframe's import map points the specifier at
// the Cap'n Web the page's RPC session with the frame runs on (see `ENTRY_POINTS` in
// ../src/files.ts), so a `main(gadget, host)` UI extends `RpcTarget` and handles `RpcStub`s from
// the copy that delivered `gadget` and `host`. Declared here rather than taken from the npm package
// so the client program stays free of dependencies the iframe does not have; at test time vitest
// aliases the specifier to `__tests__/stubs/capnweb.ts`.
declare module "capnweb" {
  // oxlint-disable-next-line typescript/no-extraneous-class -- empty on purpose: a UI only extends it
  export class RpcTarget {}
  export class RpcStub<T = unknown> {
    constructor(target: T);
    dup(): RpcStub<T>;
    onRpcBroken(callback: (error: unknown) => void): void;
    [Symbol.dispose](): void;
  }
}
