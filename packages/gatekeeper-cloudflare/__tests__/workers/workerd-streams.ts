// The streams that only Workerd has, made in Node.
import { createHash } from "node:crypto";

class NodeDigestStream extends WritableStream<Uint8Array> {
  readonly digest: Promise<ArrayBuffer>;

  constructor() {
    const hash = createHash("sha256");
    const done = Promise.withResolvers<ArrayBuffer>();
    super({
      write: (chunk) => void hash.update(chunk),
      close: () => done.resolve(new Uint8Array(hash.digest()).buffer),
    });
    this.digest = done.promise;
  }
}

Object.defineProperty(crypto, "DigestStream", { value: NodeDigestStream, configurable: true });

class NodeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let left = length;
    super({
      transform: (chunk, controller) => {
        left -= chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush: () => {
        if (left !== 0) throw new TypeError("not of the length it was said to have");
      },
    });
  }
}

Object.assign(globalThis, { FixedLengthStream: NodeFixedLengthStream });
