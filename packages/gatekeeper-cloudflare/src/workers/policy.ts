// The limits on what scripts may do with Cloudflare's API.

export const API_ORIGIN = "https://api.cloudflare.com";
export const API_BASE_PATH = "/client/v4";

/** The only logs a connection covers. Left open, a search also reads those of other products. */
export const LOG_DATASETS = ["cloudflare-workers"];

/** File types an upload may hold: ones an approval card can show as text. */
export const JS_MODULE = "application/javascript+module";
export const FILE_TYPES = [JS_MODULE, "text/plain", "application/source-map"];

/** The most a request may hold that is not an upload. It is parsed whole. */
export const MAX_JSON_BYTES = 5 * 1024 * 1024;

/**
 * The most one upload may hold. It is stored until it is decided. Cloudflare takes 64 MiB, but past
 * this a Worker can run out of memory: the gate while it reads the form, or `cf` with its own copies.
 */
export const MAX_UPLOAD_BYTES = 25_000_000;

/** Each file has its own line on the approval card. */
export const MAX_UPLOAD_FILES = 200;
