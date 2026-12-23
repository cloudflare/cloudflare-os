// The agent-facing read session for one granted observability binding.
//
// Every method funnels through `#observe`, which records the read on the approval queue before
// returning it. That is the capability-audit guarantee for this gatekeeper: a read that reaches the
// agent but not the queue would be an unaudited disclosure, so the wrapper is the invariant worth
// testing rather than any individual method. It also reports the binding's subresource on every
// read, empty results included, since the Workshop checks collaborators only against those.

import { RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { summarizeConfinementFilter } from "@gadgets/gatekeeper-kit/confinement";
import type { ApprovalQueue, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import {
  parseObservabilityTimeframe,
  type CloudflareObservabilityApi,
} from "./observability-api.js";
import type {
  CloudflareObservabilityCalculationQuery,
  CloudflareObservabilityCalculationResult,
  CloudflareObservabilityDiscoveryOptions,
  CloudflareObservabilityEventsPage,
  CloudflareObservabilityEventsQuery,
  CloudflareObservabilityFilter,
  CloudflareObservabilityInvocationsPage,
  CloudflareObservabilityInvocationsQuery,
  CloudflareObservabilityKey,
  CloudflareObservabilitySession,
  CloudflareObservabilityStatistics,
  CloudflareObservabilityTrace,
  CloudflareObservabilityTraceOptions,
  CloudflareObservabilityTracesPage,
  CloudflareObservabilityTracesQuery,
  CloudflareObservabilityValue,
  CloudflareObservabilityValueType,
} from "./types.js";

// The approval queue is the security surface for a read, so an entry has to say what was read.
// Field names and operations are the gatekeeper's own grammar and safe to show; filter *values* are
// caller text and stay out, which keeps a queue entry from becoming an exfiltration channel.
const MAX_SUMMARIZED_CONDITIONS = 5;
const MAX_TARGET_LENGTH = 120;

/** A bounded, value-free description of a filter, for an approval-queue entry. */
export function summarizeFilter(filter?: CloudflareObservabilityFilter): string {
  return summarizeConfinementFilter(filter, MAX_SUMMARIZED_CONDITIONS);
}

@validateRpc()
export class CloudflareObservabilitySessionImpl
  extends RpcTarget
  implements CloudflareObservabilitySession
{
  readonly #api: CloudflareObservabilityApi;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #target: string;
  readonly #subresource: string;

  /**
   * @param subresource What every read reports as its subresource: the bound account's (see
   * observabilitySubresourceId), on a Worker binding too.
   */
  constructor(
    api: CloudflareObservabilityApi,
    queue: RpcStub<ApprovalQueue>,
    target: string,
    subresource: string,
  ) {
    super();
    this.#api = api;
    this.#queue = queue;
    this.#target = target.slice(0, MAX_TARGET_LENGTH);
    this.#subresource = subresource;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }
  #queryDescription(
    options?: CloudflareObservabilityDiscoveryOptions,
    parsedTimeframe?: { from: number; to: number },
  ): string {
    const timeframe = parsedTimeframe
      ? `${new Date(parsedTimeframe.from).toISOString()} to ${new Date(parsedTimeframe.to).toISOString()}`
      : "the last hour";
    const filter = summarizeFilter(options?.filter);
    const search = options?.search ? "yes" : "no";
    return `${this.#target}; timeframe=${timeframe}; filter=${filter}; search=${search}`;
  }

  #resultDescription(
    count: number,
    noun: string,
    statistics?: CloudflareObservabilityStatistics,
  ): string {
    const base = `returned ${count} ${noun}`;
    if (!statistics) return base;
    return `${base} (${statistics.rowsRead} rows and ${statistics.bytesRead} bytes scanned)`;
  }

  // Every read authorizes through here, which makes `subresources` required: a read that omitted
  // them would be checked by nothing but `addObserver()`.
  #authorizeObservation(
    description: ObservationDescription & { subresources: string[] },
  ): Promise<void> {
    return this.#queue.authorizeObservation(description);
  }

  async #observe<T, O extends CloudflareObservabilityDiscoveryOptions | undefined>(
    title: string,
    options: O,
    read: (normalizedOptions: O) => Promise<T>,
    description: (result: T) => string,
  ): Promise<T> {
    const parsedTimeframe = options?.timeframe
      ? parseObservabilityTimeframe(options.timeframe)
      : undefined;
    const normalizedOptions = (
      parsedTimeframe ? { ...options, timeframe: parsedTimeframe } : options
    ) as O;
    const result = await read(normalizedOptions);
    await this.#authorizeObservation({
      title,
      description: `${this.#queryDescription(normalizedOptions, parsedTimeframe)}; ${description(result)}`,
      subresources: [this.#subresource],
    });
    return result;
  }

  async listKeys(
    options?: CloudflareObservabilityDiscoveryOptions,
  ): Promise<CloudflareObservabilityKey[]> {
    return this.#observe(
      "Discover Workers telemetry fields",
      options,
      (normalizedOptions) => this.#api.listKeys(normalizedOptions),
      (result) => this.#resultDescription(result.length, "fields"),
    );
  }

  async listValues(
    key: string,
    type: CloudflareObservabilityValueType,
    options?: CloudflareObservabilityDiscoveryOptions,
  ): Promise<CloudflareObservabilityValue[]> {
    return this.#observe(
      "Discover Workers telemetry values",
      options,
      (normalizedOptions) => this.#api.listValues(key, type, normalizedOptions),
      (result) => this.#resultDescription(result.length, "values"),
    );
  }

  async listEvents(
    query?: CloudflareObservabilityEventsQuery,
  ): Promise<CloudflareObservabilityEventsPage> {
    return this.#observe(
      "Read Workers events",
      query,
      (normalizedQuery) => this.#api.listEvents(normalizedQuery),
      (result) => this.#resultDescription(result.events.length, "events", result.statistics),
    );
  }

  async listInvocations(
    query?: CloudflareObservabilityInvocationsQuery,
  ): Promise<CloudflareObservabilityInvocationsPage> {
    return this.#observe(
      "Read Worker invocations",
      query,
      (normalizedQuery) => this.#api.listInvocations(normalizedQuery),
      (result) =>
        this.#resultDescription(result.invocations.length, "invocations", result.statistics),
    );
  }

  async listTraces(
    query?: CloudflareObservabilityTracesQuery,
  ): Promise<CloudflareObservabilityTracesPage> {
    return this.#observe(
      "Read Worker traces",
      query,
      (normalizedQuery) => this.#api.listTraces(normalizedQuery),
      (result) =>
        this.#resultDescription(result.traces.length, "trace summaries", result.statistics),
    );
  }

  async getTrace(
    traceId: string,
    options?: CloudflareObservabilityTraceOptions,
  ): Promise<CloudflareObservabilityTrace> {
    const traceOptions =
      options?.timeframe !== undefined ? { timeframe: options.timeframe } : undefined;
    return this.#observe(
      "Read Worker trace",
      traceOptions,
      (normalizedOptions) => this.#api.getTrace(traceId, normalizedOptions),
      (result) =>
        this.#resultDescription(
          result.count,
          `trace events${result.truncated ? " (truncated)" : ""}`,
          result.statistics,
        ),
    );
  }

  async calculate(
    query: CloudflareObservabilityCalculationQuery,
  ): Promise<CloudflareObservabilityCalculationResult> {
    return this.#observe(
      "Calculate Workers metrics",
      query,
      (normalizedQuery) => this.#api.calculate(normalizedQuery),
      (result) =>
        this.#resultDescription(
          result.calculations.length,
          `calculations${result.incomplete ? " (incomplete)" : ""}`,
          result.statistics,
        ),
    );
  }
}
