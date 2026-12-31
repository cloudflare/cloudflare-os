// Form uploads: one JSON part, and files.

import { FILE_TYPES, MAX_UPLOAD_FILES } from "./policy";

export type UploadedFile = { name: string; type: string; bytes: Uint8Array };
export type Form = { json: string; files: UploadedFile[] };

const FILE_NAME = /^[\w@-][\w@.-]*(\/[\w@-][\w@.-]*)*$/;

/**
 * Reads a form whose JSON part has this name. Anything Cloudflare might read
 * differently is refused: approval shows what we read, and sends that.
 */
export async function readForm(
  bytes: BodyInit,
  contentType: string,
  jsonPart: string,
): Promise<Form | { refuse: string }> {
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    return { refuse: "This request takes a form, as in curl -F or upload-version." };
  }
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
  } catch {
    return { refuse: "The body is not a form that can be read." };
  }
  const json: string[] = [];
  const files: UploadedFile[] = [];
  for (const [name, part] of form as unknown as Iterable<[string, string | File]>) {
    if (name === jsonPart) {
      json.push(typeof part === "string" ? part : await part.text());
      continue;
    }
    if (typeof part === "string") return { refuse: `The form cannot set "${name}".` };
    if (files.length === MAX_UPLOAD_FILES) {
      return { refuse: `A form here can hold at most ${MAX_UPLOAD_FILES} files.` };
    }
    const type = part.type.split(";")[0]!.trim();
    if (part.name !== name || !FILE_NAME.test(name)) {
      return { refuse: `Name the part "${name}" after its file, "${part.name}", as in a.js=@a.js.` };
    }
    if (!FILE_TYPES.includes(type)) {
      return { refuse: `"${name}" has type "${type}". Use one of ${FILE_TYPES.join(", ")}.` };
    }
    if (files.some((file) => file.name === name)) {
      return { refuse: `The form has "${name}" more than once.` };
    }
    const bytes = new Uint8Array(await part.arrayBuffer());
    try {
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return { refuse: `"${name}" is not UTF-8 text, so the approval card could not show it.` };
    }
    files.push({ name, type, bytes });
  }
  if (json.length !== 1) return { refuse: `The form needs one "${jsonPart}" part.` };
  if (!files.length) return { refuse: "The form has no files." };
  return { json: json[0]!, files };
}
