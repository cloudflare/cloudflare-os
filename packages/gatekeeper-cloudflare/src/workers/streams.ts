/** A stream that takes each piece only once it is asked for it, so no more than one is held. */
export function streamOf(given: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const pieces = given[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await pieces.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel() {
        await pieces.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}
