import type { ProviderResponse } from "@gadgets/gatekeeper-http";

export type CloudflareError = { code: number; message: string };

/**
 * Cloudflare's own explanation of a refusal, when it sent one. `cf` acts on the code: 10007 on a
 * 404 is a Worker that is not there. The rest of the answer can hold values, and is left out.
 */
export function errorsOf(response: ProviderResponse | undefined): CloudflareError[] {
  let errors: unknown;
  try {
    ({ errors } = JSON.parse(new TextDecoder().decode(response?.body)) as { errors?: unknown });
  } catch {
    return [];
  }
  if (!Array.isArray(errors)) return [];
  return errors.flatMap((error: Partial<CloudflareError> | null) =>
    typeof error?.code === "number" && typeof error.message === "string"
      ? [{ code: error.code, message: error.message }]
      : [],
  );
}
