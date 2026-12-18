import {
  clampToolDefinition,
  clampToolSummary,
  McpCallNotDispatchedError,
  McpProtocolError,
  McpResponseLimitError,
  type ToolIndex,
  type McpClient,
  type McpTool,
} from "@gadgets/mcp-shared/client";
import {
  McpCredentialChangedError,
  type CredentialChange,
  withClient,
  type ConnectionAccount,
} from "@gadgets/mcp-shared/connection";
import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import { readTextCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  guardedFetch,
  MAX_RESPONSE_BYTES,
  isAllowedUrl,
} from "@gadgets/mcp-shared/fetch";

/** EmDash applies its 8 MiB manifest limit to stored import plans as well. */
export const maxManifestBytes = 8 * 1024 * 1024;
const maxPlanResponseBytes = maxManifestBytes + 64 * 1024;

export type Data = Record<string, unknown>;
export function obj(value: unknown): Data {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an EmDash object.");
  return value as Data;
}
export function str(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new Error("Missing EmDash identifier.");
  return value;
}
export function rows(value: unknown): Data[] {
  if (!Array.isArray(value)) throw new Error("Missing EmDash list.");
  return value.map(obj);
}
export function pick(source: Data, keys: string) {
  return Object.fromEntries(
    keys
      .split(" ")
      .filter((k) => Object.hasOwn(source, k))
      .map((k) => [k, source[k]]),
  );
}
export function segment(value: unknown): string {
  const id = str(value);
  if (
    id === "." ||
    id === ".." ||
    /[\\/%?#]/.test(id) ||
    [...id].some((c) => c.charCodeAt(0) < 32) ||
    id.length > 512
  )
    throw new Error("Invalid EmDash path component.");
  return encodeURIComponent(id);
}
export function temporary(value: unknown): value is string {
  return typeof value === "string" && /^pending:[a-f0-9-]{36}$/.test(value);
}
export function pendingReference(value: unknown): value is string {
  return typeof value === "string" && temporary(value.replace(/^revision:/, ""));
}
/** A saved resource must fit in its URL and never resolve as a pending action or revision. */
export function supportsResourceKey(value: unknown): value is string {
  if (pendingReference(value)) return false;
  try {
    segment(value);
    return true;
  } catch {
    return false;
  }
}
/** Media keys can contain literal URL punctuation, including percent signs. */
export function storagePath(value: unknown) {
  return str(value)
    .split("/")
    .map((part) => {
      if (!part || part === "." || part === "..") throw new Error("Invalid EmDash media key.");
      return encodeURIComponent(part);
    })
    .join("/");
}
export function filePath(value: unknown) {
  return str(value).split("/").map(segment).join("/");
}

export function parseJson(text: string): unknown {
  // SyntaxError messages can contain fragments of vendor data.
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("EmDash returned invalid JSON.");
  }
}
// MCP supplies the provider code without an HTTP status. Match REST for
// known refusals so apply can distinguish them from ambiguous outcomes.
const mcpStatuses = new Map<string, number>([
  ["NOT_FOUND", 404],
  ["TRANSFER_OPERATION_NOT_FOUND", 404],
  ["TRANSFER_PLAN_BLOCKED", 409],
  ["INSUFFICIENT_SCOPE", 403],
  ["INSUFFICIENT_PERMISSIONS", 403],
  ["FORBIDDEN", 403],
  ["PERMISSION_DENIED", 403],
  ["TRANSFER_APPROVAL_INVALID", 403],
  ["CONFLICT", 409],
  ["LIST_CONFLICT", 409],
  ["TRANSFER_INVALID_STATE", 409],
  ["TRANSFER_LEASE_ACTIVE", 409],
  ["TRANSFER_PACKAGE_DIGEST_MISMATCH", 409],
  ["TRANSFER_PLAN_DIGEST_MISMATCH", 409],
  ["STORAGE_NOT_CONFIGURED", 503],
  ["TRANSFER_FILE_MISSING", 422],
  ["TRANSFER_DECISIONS_INVALID", 422],
]);

// Exception messages and enumerable properties can cross RPC into logs.
// A provider's code field can contain arbitrary diagnostics, even in capitals.
const diagnosticCodes = new Set([
  ...mcpStatuses.keys(),
  "INVALID_TOKEN",
  "EMAIL_IN_USE",
  "SELF_ROLE_CHANGE",
  "LAST_ADMIN",
  "VALIDATION_ERROR",
  "INVALID_TYPE",
  "INVALID_STATE",
  "COLLECTION_NOT_FOUND",
  "DUPLICATE_SLUG",
  "INVALID_TITLE_FIELD",
  "INVALID_DATE_FIELD",
  "WORK_LEASE_ACTIVE",
  "WORK_CHANGED",
  "SEARCH_NOT_ENABLED",
  "NO_SEARCHABLE_FIELDS",
  "SEARCH_UNAVAILABLE",
  "BLOCK_TYPE_BREAKING_CHANGE",
  "ENTRY_LOCKED",
  "INVALID_CURSOR",
  "PAYLOAD_TOO_LARGE",
  "RATE_LIMITED",
  "COMMENTS_CLOSED",
  "COMMENTS_DISABLED",
  "COMMENT_REJECTED",
  "TURNSTILE_FAILED",
  "TRANSFER_APPROVAL_REQUIRED",
  "TRANSFER_TARGET_NOT_EMPTY",
  "TRANSFER_MANIFEST_INVALID",
  "TRANSFER_UNSUPPORTED_FORMAT",
  "TRANSFER_UNSUPPORTED_FEATURE",
  "TRANSFER_LIMIT_EXCEEDED",
  "TRANSFER_FILE_NOT_DECLARED",
  "TRANSFER_FILE_SIZE_MISMATCH",
  "TRANSFER_FILE_DIGEST_MISMATCH",
  "TRANSFER_PATH_INVALID",
  "INVALID_RESPONSE",
  "UPLOAD_FAILED",
  "DOWNLOAD_FAILED",
]);

export class ProviderError extends Error {
  readonly code: string;
  readonly #details?: Data;
  constructor(
    readonly status: number,
    code: unknown,
    details?: Data,
    readonly credentialChange?: CredentialChange,
  ) {
    const known = typeof code === "string" && diagnosticCodes.has(code) ? code : "REQUEST_FAILED";
    super("EmDash request failed (" + status + ", " + known + ").");
    this.code = known;
    if (known === "TRANSFER_APPROVAL_REQUIRED") this.#details = details;
  }
  get details() {
    return this.#details;
  }
}
/** A complete catalog check found the selected definition unusable. */
export class PluginDefinitionError extends Error {}

// JSON-RPC errors can quote site data, including in a nested cause. Keep
// locally constructed refusals distinct from an indeterminate MCP failure.
function mcpFailure(error: unknown): never {
  if (error instanceof PluginDefinitionError || error instanceof ProviderError) throw error;
  if (error instanceof McpResponseLimitError && error.method === "tools/list")
    throw new McpResponseLimitError(
      "tools/list",
      "The site's MCP tool catalog exceeds 2 MiB. Ask the site administrator to reduce the enabled tools or their schemas. Search runs after the catalog loads.",
    );
  if (error instanceof McpCredentialChangedError) throw error;
  if (error instanceof McpCallNotDispatchedError)
    throw new McpCallNotDispatchedError("The EmDash MCP request could not be sent.");
  throw new Error("The EmDash MCP request failed.");
}

type PluginView = "pin" | "summary" | "schema";
type Plugin = McpTool & { hash: string };
type PluginSummary = Plugin & { unavailable?: string };

// A single selected schema gets its own byte budget. Never let a truncated
// catalog projection stand in for the JSON a caller needs to construct input.
function pluginSchemaError(schema: unknown) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return "This tool has no input schema.";
  if (new TextEncoder().encode(JSON.stringify(schema)).byteLength > 96 * 1024)
    return "This tool's input schema exceeds 96 KiB.";
  return undefined;
}

// Fingerprint the complete wire definition before projection. Scan to the end
// even for a single tool so an ambiguous name can never become a grant.
// Only getTool needs a schema, and it requests exactly one.
async function catalogTools(
  client: McpClient,
  names: string[],
  view: PluginView,
): Promise<Plugin[]> {
  const selected = new Set(names);
  const matches = new Map<string, Promise<Plugin>>();
  const unavailable = new Set<string>();
  const catalog = await client.listTools(1, (tool) => {
    const name = tool.name;
    if (!selected.has(name) || !name.includes("__")) return false;
    const issue = matches.has(name)
      ? "Ambiguous EmDash plugin tool."
      : pluginSchemaError(tool.inputSchema);
    if (issue) {
      if (view !== "summary") throw new PluginDefinitionError(issue);
      unavailable.add(name);
      return false;
    }
    const definition =
      view === "schema"
        ? { ...clampToolDefinition(tool), inputSchema: obj(tool.inputSchema) }
        : view === "summary"
          ? clampToolSummary(tool)
          : { name };
    matches.set(
      name,
      digest([tool]).then((hash) => ({ ...definition, hash })),
    );
    // Keep only the checked projection above, never a second copy in the client.
    return false;
  });
  if (catalog.truncated) throw new Error("This EmDash tool catalog exceeds the supported size.");
  if (view === "summary")
    return Promise.all(
      [...matches].filter(([name]) => !unavailable.has(name)).map(([, summary]) => summary),
    );
  if (matches.size !== names.length)
    throw new PluginDefinitionError("Choose existing EmDash plugin tools by their exact names.");
  return Promise.all(matches.values());
}
export function digest(parts: unknown[]) {
  return sha256Hex(JSON.stringify(parts));
}
export async function sha256Hex(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
export type WritePermission =
  | "content"
  | "visitor"
  | "media"
  | "transfer:analyze"
  | "transfer:execute";
export interface Source {
  origin: string;
  epoch(permission?: WritePermission): Promise<string>;
  forAction(epoch: string, onDispatch: () => void): Source;
  get(path: string, params?: Data): Promise<Data>;
  send(
    method: string,
    path: string,
    data?: Data | FormData | Uint8Array,
    params?: Data,
  ): Promise<Data>;
  binary(path: string, params?: Data): Promise<Response>;
  uploadTarget(target: Data, bytes: Uint8Array): Promise<void>;
  transferScopes(): Promise<string[]>;
  tools(requireDecisionFor?: string): Promise<McpTool[]>;
  plugins(names: string[], view: PluginView): Promise<Plugin[]>;
  pluginPage(search: string, offset: number): Promise<PluginSummary[]>;
  tool(name: string, args: Data, write?: boolean, hash?: string): Promise<Data>;
}

/** Discover once before dispatch. A failed or timed-out write is never retried over REST. */
export async function supports(api: Source, name: string, requiresMcp = false) {
  // A one-time transfer grant works only through MCP. Falling back on
  // a catalog outage would turn a retryable read into a refused REST write.
  const transfer = name.startsWith("site_import_") || name.startsWith("site_export_");
  const contentWrite = name === "content_create" || name === "content_update";
  try {
    return (await api.tools(transfer || contentWrite || requiresMcp ? name : undefined)).some(
      (t) => t.name === name,
    );
  } catch (error) {
    // EmDash registers the built-in tools independently of the plugin
    // schemas that can overflow tools/list. Never guess a plugin name.
    if (
      (restTransferScopes.has(name) || contentWrite) &&
      error instanceof McpResponseLimitError &&
      error.method === "tools/list"
    )
      return true;
    if (transfer || requiresMcp) throw error;
    return false;
  }
}
// REST checks these scopes before running a step. MCP can additionally
// accept a one-time approval for the caller that started that operation.
const restTransferScopes = new Map<string, string[]>([
  ["site_transfer_capabilities", ["transfer:export", "transfer:analyze", "transfer:execute"]],
  ["site_export_start", ["transfer:export"]],
  ["site_export_status", ["transfer:export"]],
  ["site_import_analyze", ["transfer:analyze"]],
  ["site_import_start", ["transfer:execute"]],
  ["site_import_resume", ["transfer:execute"]],
  ["site_import_status", ["transfer:analyze", "transfer:execute"]],
  ["site_import_receipt", ["transfer:analyze", "transfer:execute"]],
]);

export async function route(
  api: Source,
  name: string,
  args: Data,
  rest: () => Promise<Data>,
  write = false,
) {
  const scopes = restTransferScopes.get(name);
  if (scopes && (await api.transferScopes()).some((s) => scopes.includes(s))) return rest();
  return (await supports(api, name)) ? api.tool(name, args, write) : rest();
}

export function endpoint(origin: string) {
  return origin + "/_emdash/api/mcp";
}

/** The one MCP setting a site session takes from the Worker: the name it introduces itself by. */
export type SessionEnv = { MCP_CLIENT_NAME?: string };
/** Copies only that name, so no other deployment setting reaches a request to a site. */
export const sessionEnv = (env: SessionEnv): SessionEnv => ({ MCP_CLIENT_NAME: env.MCP_CLIENT_NAME });

export class EmDashApi implements Source {
  constructor(
    readonly origin: string,
    private readonly account: ConnectionAccount & {
      epoch(identity?: string, permission?: WritePermission): Promise<string | { denied: string }>;
      transferScopes(): Promise<string[]>;
      hasPluginScope(): Promise<boolean>;
    },
    private readonly identity?: string,
    private readonly onDispatch?: () => void,
    private readonly env: SessionEnv = {},
  ) {}
  async epoch(permission?: WritePermission) {
    const result = await this.account.epoch(this.identity, permission);
    if (typeof result !== "string") throw new ActionApplyError(result.denied);
    return result;
  }
  transferScopes() {
    return this.account.transferScopes();
  }
  /** Keep credentials stable from the approval check through the last upload or tool call. */
  forAction(epoch: string, onDispatch: () => void) {
    const live = this.account;
    const check = async (permission?: WritePermission) => {
      const current = await this.epoch(permission);
      if (current !== epoch) throw new Error("EmDash account changed. Review this action again.");
      return current;
    };
    return new EmDashApi(
      this.origin,
      {
        epoch: (_, permission) => check(permission),
        async transferScopes() {
          const scopes = await live.transferScopes();
          await check();
          return scopes;
        },
        hasPluginScope: () => live.hasPluginScope(),
        async getConnection(url) {
          const c = await live.getConnection(url);
          await check();
          return c;
        },
        async assertConnectionCurrent(url, generation) {
          await live.assertConnectionCurrent(url, generation);
          await check();
        },
        async setMcpSessionId(...args) {
          await check();
          return live.setMcpSessionId(...args);
        },
        // The account checks the rejected request's own endpoint and generation.
        // Checking the current epoch first would hide an intervening reconnect.
        noteCredentialsExpired: (...args) => live.noteCredentialsExpired(...args),
      },
      this.identity,
      onDispatch,
      this.env,
    );
  }
  async #request(
    method: string,
    path: string,
    data?: Data | FormData | Uint8Array,
    params?: Data,
    contentType?: string,
  ) {
    const url = new URL(this.origin + "/_emdash/api/" + path);
    if (
      url.origin !== this.origin ||
      !url.pathname.startsWith("/_emdash/api/") ||
      url.hash ||
      url.search
    )
      throw new Error("Invalid EmDash endpoint.");
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined && value !== null)
        url.searchParams.set(
          key,
          typeof value === "object" ? JSON.stringify(value) : String(value),
        );
    }
    const headers = new Headers({ Accept: "application/json" });
    if (contentType) headers.set("Content-Type", contentType);
    const server = endpoint(this.origin);
    const auth = await this.account.getConnection(server);
    if (!auth.authorization) throw new Error("Reconnect your EmDash account.");
    // The public comment endpoint is a visitor form. It decides whether a
    // server-side submission is accepted or the visitor must use the site.
    const visitor = path.startsWith("comments/");
    if (!visitor) headers.set("Authorization", "Bearer " + auth.authorization);
    // getConnection can refresh a grant with narrower scopes. The visitor
    // endpoint receives no token, so it cannot enforce the refreshed scope.
    else if (method === "POST") await this.epoch("visitor");

    let body: BodyInit | undefined;
    if (data instanceof FormData || data instanceof Uint8Array) body = data;
    else if (data !== undefined) {
      body = JSON.stringify(data);
      headers.set("Content-Type", "application/json");
    }
    if (method !== "GET") this.onDispatch?.();
    const response = await fetch(url, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(45000),
    });
    if (!response.ok) {
      const change =
        response.status === 401 && !visitor
          ? await this.account.noteCredentialsExpired(
              server,
              auth.generation,
              auth.credentialRevision,
            )
          : undefined;
      let error: Data = {};
      try {
        error = obj(obj(JSON.parse(await readTextCapped(response, 32768))).error);
      } catch {
        /* non-JSON HTTP failure */
      }
      throw new ProviderError(response.status, error.code, undefined, change || undefined);
    }
    return response;
  }
  async uploadTarget(target: Data, bytes: Uint8Array) {
    await this.epoch();
    const url = new URL(str(target.uploadUrl), this.origin);
    const localPath = "media/" + segment(target.mediaId) + "/upload";
    if (target.method !== "PUT" || !isAllowedUrl(url.href))
      throw new Error("Invalid EmDash upload target.");
    const headers = new Headers();
    for (const [key, value] of Object.entries(obj(target.headers))) {
      if (/^(content-type|content-md5|x-amz-[a-z0-9-]+)$/i.test(key)) headers.set(key, str(value));
    }
    if (url.origin === this.origin) {
      if (url.href !== this.origin + "/_emdash/api/" + localPath)
        throw new Error("Unexpected local upload target.");
      const response = await this.#request(
        "PUT",
        localPath,
        bytes,
        undefined,
        str(headers.get("content-type")),
      );
      await response.body?.cancel();
    } else {
      // A signed storage request is self-authenticating. Never send the CMS
      // bearer or redirect the bytes to a different host.
      this.onDispatch?.();
      const response = await fetch(url, {
        method: "PUT",
        headers,
        body: bytes,
        redirect: "manual",
        signal: AbortSignal.timeout(45000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new ProviderError(response.status, "UPLOAD_FAILED");
    }
  }
  async binary(path: string, params?: Data) {
    if (!path.includes("://")) return this.#request("GET", path, undefined, params);
    // A delivery URL may name the site's asset CDN. Never attach CMS credentials to it.
    if (!isAllowedUrl(path)) throw new Error("Invalid delivery URL.");
    const response = await guardedFetch(path, { method: "GET" }, { timeoutMs: 45000 });
    if (!response.ok) throw new ProviderError(response.status, "DOWNLOAD_FAILED");
    return response;
  }
  get(path: string, params?: Data) {
    return this.send("GET", path, undefined, params);
  }
  async send(method: string, path: string, data?: Data | FormData | Uint8Array, params?: Data) {
    const response = await this.#request(method, path, data, params);
    if (response.status === 204) return {};
    // Final analysis returns the complete plan after saving it. Use the same
    // allowance as a subsequent plan read, including the operation envelope.
    const planResponse =
      (method === "GET" && /^admin\/transfer\/imports\/[^/]+\/plan$/.test(path)) ||
      (method === "POST" && /^admin\/transfer\/imports\/[^/]+\/analyze$/.test(path));
    const payload = obj(
      parseJson(
        await readTextCapped(response, planResponse ? maxPlanResponseBytes : MAX_RESPONSE_BYTES),
      ),
    );
    if (payload.success !== true) throw new ProviderError(response.status, "INVALID_RESPONSE");
    if (Array.isArray(payload.data)) return { items: payload.data };
    return obj(payload.data ?? {});
  }
  // Initialization, catalog pages, session recovery and the final call
  // share one deadline, including a plugin's definition check before a write.
  #withClient<T>(operation: (client: McpClient) => Promise<T>, retryOnExpiry = true) {
    return withClient(this.env, this.account, endpoint(this.origin), operation, {
      deadline: Date.now() + DEFAULT_REQUEST_TIMEOUT_MS,
      retryOnExpiry,
    });
  }
  plugins(names: string[], view: PluginView) {
    return this.#withClient((client) => catalogTools(client, names, view)).catch(mcpFailure);
  }
  #catalog?: { epoch: string; expires: number; value: Promise<ToolIndex> };
  async tools(requireDecisionFor?: string) {
    const epoch = await this.epoch();
    if (!this.#catalog || this.#catalog.epoch !== epoch || this.#catalog.expires <= Date.now()) {
      this.#catalog = { epoch, expires: Date.now() + 15000, value: this.#loadTools() };
    }
    const catalog = this.#catalog;
    const { tools, truncated } = await catalog.value.catch((error: unknown) => {
      if (this.#catalog === catalog) this.#catalog = undefined;
      throw error;
    });
    if (truncated && requireDecisionFor && !tools.some((t) => t.name === requireDecisionFor))
      throw new McpResponseLimitError(
        "tools/list",
        "The MCP catalog is incomplete. Cannot confirm tool availability.",
      );
    return tools;
  }
  async #loadTools() {
    // Built-in routing needs names only. Installed plugins have a separate picker.
    return this.#withClient((client) =>
      client.listMatchingToolIndex(512, (tool) => !tool.name.includes("__")),
    ).catch((error: unknown) => {
      // A REST-only site has no MCP route. withClient wraps initialization
      // errors to indicate that it never dispatched the requested call.
      const cause = error instanceof McpCallNotDispatchedError ? error.cause : error;
      if (
        cause instanceof McpProtocolError &&
        (cause.httpStatus === 404 || cause.httpStatus === 405 || cause.code === -32601)
      )
        return { tools: [], truncated: false };
      return mcpFailure(error);
    });
  }
  async pluginPage(search: string, offset: number) {
    return this.#withClient(async (client) => {
      // Skip matches before projection so neither earlier pages nor unrelated
      // schemas consume the result budget. The extra match indicates another page.
      let skipped = 0;
      // Match by position so duplicate names never inherit another row's definition.
      const definitions: Promise<{ hash: string; unavailable?: string }>[] = [];
      const summaries = await client.listMatchingToolSummaries(51, (tool) => {
        if (!tool.name.includes("__")) return false;
        const description = typeof tool.description === "string" ? tool.description : "";
        if (!(tool.name + " " + description).toLowerCase().includes(search) || skipped++ < offset)
          return false;
        const unavailable = pluginSchemaError(tool.inputSchema);
        definitions.push(digest([tool]).then((hash) => ({ hash, unavailable })));
        return true;
      });
      return Promise.all(
        summaries.map(async (tool, i) => ({ ...tool, ...(await definitions[i]) })),
      );
    }).catch(mcpFailure);
  }
  async tool(name: string, args: Data, write = false, hash?: string) {
    let attempted = false;
    const result = await this.#withClient(async (client) => {
      if (hash) {
        // getConnection may just have refreshed the grant. This is a
        // definite rejection because tools/call has not yet been attempted.
        if (!(await this.account.hasPluginScope()))
          throw new ProviderError(403, "INSUFFICIENT_SCOPE");
        const [current] = await catalogTools(client, [name], "pin");
        if (current.hash !== hash)
          throw new PluginDefinitionError("The selected plugin changed. Reselect the plugin tool.");
      }
      attempted = write;
      return client.callTool(name, args);
    }, !write).catch((error) => {
      // withClient checks the live generation inside tools/call. A typed
      // refusal guarantees this call never ran. Preserve earlier dispatches.
      if (attempted && !(error instanceof McpCallNotDispatchedError)) this.onDispatch?.();
      if (
        !write &&
        name === "byline_list" &&
        error instanceof McpResponseLimitError &&
        error.method === "tools/call"
      )
        throw new ResponseTooLargeError("This byline page exceeds the 2 MiB MCP response limit.");
      return mcpFailure(error);
    });
    if (write) this.onDispatch?.();
    const text = result.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n");
    if (result.isError) {
      const code = typeof result._meta?.code === "string" ? result._meta.code : undefined;
      const details = result._meta?.details;
      throw new ProviderError(
        mcpStatuses.get(code ?? "") ?? 400,
        code,
        details ? obj(details) : undefined,
      );
    }
    if (hash) return { text, data: result.structuredContent };
    const data: unknown = result.structuredContent ?? parseJson(text);
    return Array.isArray(data) ? { items: data } : obj(data);
  }
}
