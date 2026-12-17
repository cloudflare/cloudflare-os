import { PhotonImage } from "@cf-wasm/photon";
import { imageSize } from "image-size";
import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import { obj, type Data } from "./wire";

export const imageMime = (value: unknown) =>
  typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";

// A single RGBA buffer at this limit is 16 MiB. Leave space for the source,
// the decoder's scratch buffers and the Worker that owns the action journal.
const maxPixels = 4_194_304;

/** Some decoders tolerate a missing final marker. Do not overwrite an
 * existing asset with a partial download even when it can be displayed. */
function complete(bytes: Uint8Array, mime: string) {
  switch (mime) {
    case "image/jpeg":
      return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
    case "image/png":
      return [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130].every(
        (byte, index) => bytes.at(index - 12) === byte,
      );
    case "image/webp":
      return (
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) ===
        bytes.length - 8
      );
    default:
      return false;
  }
}

/** Validate the captured bytes, including streams and previously queued
 * actions. EmDash writes this file directly over the original storage key. */
export function requireReplacementBytes(args: Data, bytes: Uint8Array) {
  const mime = imageMime(obj(args.file).contentType);
  const dimensions = obj(args.dimensions);
  try {
    const { type, width, height } = imageSize(bytes);
    const format = type === "jpg" ? "image/jpeg" : "image/" + type;
    if (mime !== format || !complete(bytes, mime))
      throw new ActionApplyError("Choose a complete image matching the replacement MIME type.");
    if (width !== dimensions.width || height !== dimensions.height)
      throw new ActionApplyError("The supplied dimensions must match the replacement image.");
    if (width * height > maxPixels)
      throw new ActionApplyError("Choose a replacement image with at most 4194304 pixels.");
    using decoded = PhotonImage.new_from_byteslice(bytes);
    if (decoded.get_width() !== width || decoded.get_height() !== height)
      throw new ActionApplyError("The decoded image dimensions do not match its header.");
  } catch (error) {
    if (error instanceof ActionApplyError) throw error;
    throw new ActionApplyError("Choose a complete, decodable JPEG, PNG or WebP image.");
  }
}
