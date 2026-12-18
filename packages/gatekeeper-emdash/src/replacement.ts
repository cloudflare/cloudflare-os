import { type InitOutput, photonWasmModule } from "@cf-wasm/photon";
import { imageSize } from "image-size";
import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import { obj, type Data } from "./wire";

export const imageMime = (value: unknown) =>
  typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";

// A single RGBA buffer at this limit is 16 MiB. Leave space for the source,
// the decoder's scratch buffers and the Worker that owns the action journal.
const maxPixels = 4_194_304;

const stillOnly = "Choose a still image. Animated replacements are unsupported.";

// Walk chunk boundaries, not the raw byte stream. Compressed image data
// and metadata can contain the same four bytes as an animation marker.
function complete(bytes: Uint8Array, mime: string, width: number, height: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (i: number) =>
    String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
  if (mime === "image/jpeg") return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  if (mime === "image/png") {
    for (let i = 8; i + 12 <= bytes.length;) {
      const length = view.getUint32(i);
      const kind = tag(i + 4);
      if (kind === "acTL" || kind === "fcTL" || kind === "fdAT")
        throw new ActionApplyError(stillOnly);
      if (kind === "IEND")
        return length === 0 && i + 12 === bytes.length && view.getUint32(i + 8) === 0xae426082;
      i += 12 + length;
    }
    return false;
  }
  if (mime !== "image/webp" || view.getUint32(4, true) !== bytes.length - 8) return false;
  let frame = false;
  for (let i = 12; i < bytes.length;) {
    const length = view.getUint32(i + 4, true);
    const data = i + 8;
    const kind = tag(i);
    if (kind === "ANIM" || kind === "ANMF" || (kind === "VP8X" && bytes[data] & 2))
      throw new ActionApplyError(stillOnly);
    if (kind === "VP8X" && (i !== 12 || length !== 10)) return false;
    if (kind === "VP8 " || kind === "VP8L") {
      if (frame) return false;
      frame = true;
      // An extended WebP's canvas alone doesn't bound the underlying frame.
      if (kind === "VP8L") {
        if (length < 5 || bytes[data] !== 0x2f) return false;
        const bits = view.getUint32(data + 1, true);
        if (1 + (bits & 0x3fff) !== width || 1 + ((bits >>> 14) & 0x3fff) !== height) return false;
      } else if (
        length < 10 ||
        (view.getUint16(data + 6, true) & 0x3fff) !== width ||
        (view.getUint16(data + 8, true) & 0x3fff) !== height
      )
        return false;
    }
    i = data + length + (length & 1);
    if (i > bytes.length) return false;
  }
  return frame;
}

// Photon aborts its Rust stack on a decode error. Reuse only the compiled
// module. A fresh instance owns all input and scratch memory for this call,
// so even a trap cannot strand allocations in a long-lived Wasm heap.
// The byte decoder needs no JS imports (the other exports include DOM APIs).
const imports: WebAssembly.Imports = {};
for (const { module, name } of WebAssembly.Module.imports(photonWasmModule)) {
  (imports[module] ??= {})[name] = () => {
    throw new Error("Unsupported image operation.");
  };
}
function decode(bytes: Uint8Array) {
  const wasm = new WebAssembly.Instance(photonWasmModule, imports).exports as WebAssembly.Exports &
    InitOutput;
  const input = wasm.__wbindgen_malloc(bytes.length, 1);
  new Uint8Array(wasm.memory.buffer, input, bytes.length).set(bytes);
  const image = wasm.photonimage_new_from_byteslice(input, bytes.length);
  return { width: wasm.photonimage_get_width(image), height: wasm.photonimage_get_height(image) };
}

/** Validate the captured bytes, including streams and previously queued
 * actions. EmDash writes this file directly over the original storage key. */
export function requireReplacementBytes(args: Data, bytes: Uint8Array) {
  const mime = imageMime(obj(args.file).contentType);
  const dimensions = obj(args.dimensions);
  try {
    const { type, width, height, orientation } = imageSize(bytes);
    const format = type === "jpg" ? "image/jpeg" : "image/" + type;
    if (mime !== format || !complete(bytes, mime, width, height))
      throw new ActionApplyError("Choose a complete image matching the replacement MIME type.");
    // EmDash records the displayed dimensions. The decoder and allocation
    // checks still use the encoded raster, before EXIF rotation/reflection.
    const swap = orientation !== undefined && orientation >= 5 && orientation <= 8;
    if (
      (swap ? height : width) !== dimensions.width ||
      (swap ? width : height) !== dimensions.height
    )
      throw new ActionApplyError("The supplied dimensions must match the replacement image.");
    if (width * height > maxPixels)
      throw new ActionApplyError("Choose a replacement image with at most 4194304 pixels.");
    const decoded = decode(bytes);
    if (decoded.width !== width || decoded.height !== height)
      throw new ActionApplyError("The decoded image dimensions do not match its header.");
  } catch (error) {
    if (error instanceof ActionApplyError) throw error;
    throw new ActionApplyError("Choose a complete, decodable JPEG, PNG or WebP image.");
  }
}
