// The files of a live version, which can be far larger than an answer may be. Cloudflare gives them as
// base64 inside the version's JSON, so they are taken out of the answer as it arrives.

import { streamOf } from "./streams";

/** Takes one file's bytes, a piece at a time. */
export type FileSink = (piece: Uint8Array) => void | Promise<void>;

/** Where to put the contents of a version's files, each by its place among them. */
export type SinkOf = (index: number) => FileSink | undefined;

/** What a comparison needs to know of a file before it reads any of it. */
export type Measures = {
  size: number;
  /** As an editor counts them: the last one may lack its newline. */
  lines: number;
  digest: string;
  isText: boolean;
};
export type MeasuredFile = Measures & { name: string; type: string };

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

/** Decodes base64 that arrives in pieces. Anything that is not base64 throws: it is never skipped. */
class Base64Decoder {
  readonly #sink: FileSink;
  #held = "";
  #ended = false;

  constructor(sink: FileSink) {
    this.#sink = sink;
  }

  async write(piece: Uint8Array): Promise<void> {
    // JSON may write `/` as `\/`, and the two can arrive apart.
    const text = (this.#held + Buffer.from(piece).toString("latin1")).replaceAll("\\/", "/");
    const whole = text.endsWith("\\") ? text.length - 1 : text.length;
    const ready = whole - (whole % 4);
    this.#held = text.slice(ready);
    if (ready === 0) return;
    if (this.#ended) throw new Error("Unexpected answer.");
    const base64 = text.slice(0, ready);
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    this.#ended = padding > 0;
    const bytes = Buffer.from(base64, "base64");
    // `Buffer` drops what it cannot read, so the length tells whether it read everything.
    if (bytes.byteLength !== (ready / 4) * 3 - padding) throw new Error("Unexpected answer.");
    await this.#sink(bytes);
  }

  end(): void {
    if (this.#held !== "") throw new Error("Unexpected answer.");
  }
}

/**
 * Takes each file's contents out of the JSON of a version, and leaves `""` in their place. `sinkOf`
 * is given the file's place in `result.modules`, since its name can come after its contents, and
 * gives nothing for a file whose contents are not wanted.
 * A binding can hold JSON of the user's own, so only that exact path counts as a file.
 */
export function withoutContents(
  answer: AsyncIterable<Uint8Array>,
  sinkOf: SinkOf,
): ReadableStream<Uint8Array> {
  // The key that each open object or list was the value of.
  const path: (string | undefined)[] = [];
  const atFile = () => path.length === 4 && path[1] === "result" && path[2] === "modules";
  let index = -1;
  let key: string | undefined;
  let text: string | undefined;
  let last = "";
  let escaped = false;
  let inContents = false;
  let contents: Base64Decoder | undefined;

  function read(byte: number): boolean {
    if (text !== undefined) {
      if (escaped) escaped = false;
      else if (byte === BACKSLASH) escaped = true;
      else if (byte === QUOTE) {
        last = text;
        text = undefined;
        return false;
      }
      // Only ever compared with short keys.
      if (text.length < 32) text += String.fromCharCode(byte);
      return false;
    }
    switch (String.fromCharCode(byte)) {
      case '"':
        if (key === "content_base64" && atFile()) return true;
        text = "";
        break;
      case ":":
        key = last;
        break;
      case ",":
        key = undefined;
        break;
      case "{":
      case "[":
        path.push(key);
        key = undefined;
        if (byte === 0x7b && atFile()) index += 1;
        break;
      case "}":
      case "]":
        path.pop();
        key = undefined;
    }
    return false;
  }

  return streamOf(
    (async function* () {
      for await (const chunk of answer) {
        let at = 0;
        let from = 0;
        while (at < chunk.length) {
          if (inContents) {
            const end = chunk.indexOf(QUOTE, at);
            await contents?.write(chunk.subarray(at, end === -1 ? chunk.length : end));
            if (end === -1) {
              from = at = chunk.length;
              break;
            }
            contents?.end();
            inContents = false;
            key = undefined;
            from = end;
            at = end + 1;
          } else if (read(chunk[at++]!)) {
            const sink = sinkOf(index);
            contents = sink && new Base64Decoder(sink);
            inContents = true;
            yield chunk.subarray(from, at);
            from = at;
          }
        }
        if (from < chunk.length) yield chunk.subarray(from);
      }
    })(),
  );
}

/** Measures a file as it passes, holding none of it. */
export function measureFile(): { write: FileSink; end(): Promise<Measures> } {
  const hashing = new crypto.DigestStream("SHA-256");
  const writer = hashing.getWriter();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let newlines = 0;
  let last: number | undefined;
  let isText = true;
  const decodes = (piece?: Uint8Array) => {
    try {
      text.decode(piece, { stream: piece !== undefined });
      return true;
    } catch {
      return false;
    }
  };
  return {
    async write(piece: Uint8Array) {
      size += piece.byteLength;
      for (let at = piece.indexOf(NEWLINE); at !== -1; at = piece.indexOf(NEWLINE, at + 1))
        newlines += 1;
      last = piece.at(-1) ?? last;
      isText &&= decodes(piece);
      await writer.write(piece);
    },
    async end() {
      await writer.close();
      return {
        size,
        lines: newlines + (last === undefined || last === NEWLINE ? 0 : 1),
        digest: Buffer.from(await hashing.digest).toString("hex"),
        isText: isText && decodes(),
      };
    },
  };
}
