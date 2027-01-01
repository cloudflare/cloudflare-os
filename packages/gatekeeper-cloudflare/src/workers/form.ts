// Form uploads: one JSON part, and files.

import { FILE_TYPES, MAX_UPLOAD_FILES } from "./policy";

/** A file of an upload that waits. Each call reads it from the start. */
export type UploadedFile = {
  name: string;
  type: string;
  open(): Promise<ReadableStream<Uint8Array>>;
};
/** A file as its form holds it, to be read a piece at a time. */
export type FormFile = { name: string; type: string; part: Blob };
const FILE_NAME = /^[\w@-][\w@.-]*(\/[\w@-][\w@.-]*)*$/;

/** The files of a form that fits Cloudflare's schema, or why they cannot be shown and sent. */
export async function uploadedFiles(
  parts: Record<string, File | File[]>,
): Promise<FormFile[] | { refuse: string }> {
  const given = Object.entries(parts).flatMap(([name, value]) =>
    [value].flat().map((part) => ({ name, part })),
  );
  if (!given.length) return { refuse: "The form has no files." };
  if (given.length > MAX_UPLOAD_FILES) {
    return { refuse: `A form here can hold at most ${MAX_UPLOAD_FILES} files.` };
  }
  const files: FormFile[] = [];
  for (const { name, part } of given) {
    const type = part.type.split(";")[0]!.trim();
    if (part.name !== name) {
      return { refuse: `"${part.name}" is sent under another name, "${name}"` };
    }
    if (!FILE_NAME.test(name)) {
      return {
        refuse: `"${name}" has a name that cannot be uploaded from here. Use letters, digits, ".", "_", "-" and "@"`,
      };
    }
    if (!FILE_TYPES.includes(type)) {
      return { refuse: `"${name}" has type "${type}". Use one of ${FILE_TYPES.join(", ")}` };
    }
    if (files.some((file) => file.name === name)) {
      return { refuse: `The form has "${name}" more than once.` };
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    try {
      for await (const piece of part.stream()) text.decode(piece, { stream: true });
      text.decode();
    } catch {
      return { refuse: `"${name}" is not UTF-8 text, so the approval card could not show it.` };
    }
    files.push({ name, type, part });
  }
  return files;
}
