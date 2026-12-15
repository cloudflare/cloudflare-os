 /**
  * Defense-in-depth resource scoping helpers.
  *
  * Enforces filter complexity bounds, field-alias normalization, fallback routing
  * for upstream endpoints that ignore filters, post-response row and aggregate
  * `groupBy` re-filtering with unfiltered-total suppression, mode restrictions,
  * and scrubbing echoed caller filter values from upstream errors.
  */

 import type { GatekeeperConfinementSpec } from "./metadata/overlay-policy.js";

/** Generic leaf filter node compatible with provider filter expressions. */
export type ConfinementFilterLeaf<TOperation extends string = string> = {
  kind: "filter";
  key: string;
  operation: TOperation;
  type: "string" | "number" | "boolean";
  value?: string | number | boolean;
}

/** Generic recursive filter expression tree. */
export interface ConfinementFilterGroup<TOperation extends string = string> {
  kind: "group";
  filterCombination: "and" | "or";
  filters: ConfinementFilter<TOperation>[];
};

/** Union of a leaf filter predicate or an `and`/`or` filter group. */
export type ConfinementFilter<TOperation extends string = string> =
  | ConfinementFilterLeaf<TOperation>
  | ConfinementFilterGroup<TOperation>;

/** Result of post-response row re-filtering against a bound scope value. */
export interface PostResponseRowFilterResult<T> {
  readonly rows: T[];
  readonly droppedCount: number;
  readonly leakedValues: readonly string[];
  readonly shouldDropCount: boolean;
}

/** Result of post-response aggregate / groupBy scope filtering. */
export interface PostResponseAggregateFilterResult<TCalculation> {
  readonly calculations: TCalculation[];
  readonly droppedCount: number;
}

/** Structural shape of an aggregate calculation entry with optional grouped rows and time-series buckets. */
export interface ConfinableCalculationShape<
  TGroup = { readonly key: string; readonly value: string | number | boolean },
  TAggregate extends { readonly groups?: readonly TGroup[] } = { readonly groups?: readonly TGroup[] },
  TSeriesPoint extends { readonly groups?: readonly TGroup[] } = { readonly groups?: readonly TGroup[] },
  TSeriesBucket extends { readonly data: readonly TSeriesPoint[] } = {
    readonly data: readonly TSeriesPoint[];
  },
> {
  readonly aggregates: readonly TAggregate[];
  readonly series: readonly TSeriesBucket[];
}

/**
 * Enforces `confinement.filterBounds.maxDepth` and `maxNodes` iteratively
 * before any upstream call or recursive walk.
 */
export function validateFilterBounds(
  expression: ConfinementFilter | undefined,
  confinement: GatekeeperConfinementSpec,
): void {
  if (!expression || !confinement.filterBounds) return;
  const { maxDepth, maxNodes } = confinement.filterBounds;
  let count = 0;
  const pending: Array<{ filter: ConfinementFilter; depth: number }> = [
    { filter: expression, depth: 1 },
  ];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (++count > maxNodes) {
      throw new Error(`The filter contains too many conditions (max ${maxNodes}).`);
    }
    if (current.depth > maxDepth) {
      throw new Error(`Filter nesting is too deep (max ${maxDepth}).`);
    }
    if (current.filter.kind === "group") {
      for (const child of current.filter.filters) {
        pending.push({ filter: child, depth: current.depth + 1 });
      }
    }
  }
}

/**
 * Applies `confinement.fieldAliases` (`stripPrefix`) in declaration order to
 * map a caller field reference to the provider's canonical indexed field name.
 */
export function normalizeConfinementFieldKey(
  key: string,
  confinement: GatekeeperConfinementSpec,
): string {
  for (const alias of confinement.fieldAliases ?? []) {
    if (key.startsWith(alias.stripPrefix)) {
      return key.slice(alias.stripPrefix.length);
    }
  }
  return key;
}

/**
 * Rewrites every leaf key in a caller filter tree using `confinement.fieldAliases`.
 * Caller must validate bounds via `validateFilterBounds` first.
 */
export function normalizeFilterKeys<TOperation extends string = string>(
  expression: ConfinementFilter<TOperation>,
  confinement: GatekeeperConfinementSpec,
): ConfinementFilter<TOperation> {
  if (expression.kind === "group") {
    return {
      kind: "group",
      filterCombination: expression.filterCombination,
      filters: expression.filters.map((child) => normalizeFilterKeys(child, confinement)),
    };
  }
  return {
    kind: "filter",
    key: normalizeConfinementFieldKey(expression.key, confinement),
    operation: expression.operation,
    type: expression.type,
    ...(expression.value !== undefined ? { value: expression.value } : {}),
  };
}

/**
 * Validates caller filter bounds, normalizes caller field aliases, and prepends
 * an immutable equality filter on `confinement.scopeField` when bound to a single resource.
 */
export function buildScopedFilters<TOperation extends string = string>(
  boundValue: string | undefined,
  expression: ConfinementFilter<TOperation> | undefined,
  confinement: GatekeeperConfinementSpec,
): ConfinementFilter<TOperation | "eq">[] {
  validateFilterBounds(expression, confinement);
  const filters: ConfinementFilter<TOperation | "eq">[] = [];
  if (boundValue !== undefined) {
    filters.push({
      kind: "filter",
      key: confinement.scopeField,
      operation: "eq",
      type: "string",
      value: boundValue,
    });
  }
  if (expression) {
    filters.push(normalizeFilterKeys(expression, confinement));
  }
  return filters;
}

/**
 * Returns true when a discovery request is resource-bound or carries a caller filter, requiring
 * fallback to a filter-honoring query endpoint regardless of `confinement.filterUnreliable` so
 * direct discovery paths that do not transmit filters can never bypass Worker confinement.
 */
export function shouldUseConfinementFallback(
  boundValue: string | undefined,
  hasCallerFilter: boolean,
  _confinement?: GatekeeperConfinementSpec,
): boolean {
  return boundValue !== undefined || hasCallerFilter;
}

const FORBIDDEN_ROW_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Resolves a compiled dot-separated `confinement.postFilter.rowField` path (for example
 * `"$metadata.service"`) against a response row, returning the string value when present.
 */
export function extractConfinementRowField(row: unknown, rowField: string): string | undefined {
  const segments = rowField.split(".");
  if (segments.length === 0) return undefined;
  let current: unknown = row;
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      FORBIDDEN_ROW_PATH_SEGMENTS.has(segment) ||
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, segment)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === "string" ? current : undefined;
}

/**
 * Re-filters response rows locally against the bound scope value.  * Any dropped row indicates the upstream API failed to honor the scope filter, so
 * `shouldDropCount` always instructs the caller to withhold unverified account-wide total counts.
 */
export function applyPostResponseRowFilter<T>(
  rows: readonly T[],
  boundValue: string | undefined,
  extractRowScope: ((row: T) => string | undefined) | undefined,
  confinement: GatekeeperConfinementSpec,
): PostResponseRowFilterResult<T> {
  if (boundValue === undefined) {
    return {
      rows: [...rows],
      droppedCount: 0,
      leakedValues: [],
      shouldDropCount: false,
    };
  }
  if (!confinement.postFilter) {
    throw new Error(
      `Missing required confinement.postFilter policy for bound scope "${confinement.scopeField}"`,
    );
  }
  const resolveScope =
    extractRowScope ?? ((row: T) => extractConfinementRowField(row, confinement.postFilter!.rowField));
  const kept: T[] = [];
  const leaked = new Set<string>();
  for (const row of rows) {
    const rowScope = resolveScope(row);
    if (rowScope === boundValue) {
      kept.push(row);
    } else {
      leaked.add(rowScope ?? "(missing)");
    }
  }

  const droppedCount = rows.length - kept.length;
  return {
    rows: kept,
    droppedCount,
    leakedValues: [...leaked],
    shouldDropCount: droppedCount > 0,
  };
}

/**
 * Filters post-response aggregate calculations and time-series buckets against a
 * bound resource scope whenever grouped rows carry scope keys (defending against
 * filter-ignoring aggregate endpoints that leak foreign resource names in `groupBy` buckets).
 */
export function applyPostResponseAggregateFilter<
  TGroup extends { readonly key: string; readonly value: string | number | boolean },
  TAggregate extends { readonly groups?: readonly TGroup[] },
  TSeriesPoint extends { readonly groups?: readonly TGroup[] },
  TSeriesBucket extends { readonly data: readonly TSeriesPoint[] },
  TCalculation extends ConfinableCalculationShape<TGroup, TAggregate, TSeriesPoint, TSeriesBucket>,
>(
  calculations: readonly TCalculation[],
  boundValue: string | undefined,
  scopeKeys: ReadonlySet<string>,
  normalizeKey: (key: string) => string = (k) => k,
  options?: { readonly requireScopeGroup?: boolean },
): PostResponseAggregateFilterResult<TCalculation> {
  if (boundValue === undefined) {
    return { calculations: [...calculations], droppedCount: 0 };
  }

  const hasForeignGroup = (groups: readonly TGroup[] | undefined): boolean => {
    if (!groups || groups.length === 0) return false;
    for (const g of groups) {
      if (scopeKeys.has(normalizeKey(g.key)) && g.value !== boundValue) {
        return true;
      }
    }
    return false;
  };

  // Once any point in the response carries a foreign Worker group, Cloudflare has proven it
  // ignored the scope filter; withhold unlabelled totals/series points just like event totals.
  const detectedForeignGroup = calculations.some(
    (calc) =>
      calc.aggregates.some((agg) => hasForeignGroup(agg.groups)) ||
      calc.series.some((bucket) => bucket.data.some((point) => hasForeignGroup(point.groups))),
  );
  const requireScopeGroup = options?.requireScopeGroup === true || detectedForeignGroup;

  const isAllowedGroups = (groups: readonly TGroup[] | undefined): boolean => {
    if (!groups || groups.length === 0) return !requireScopeGroup;
    let matchedScopeGroup = false;
    for (const g of groups) {
      const normalizedKey = normalizeKey(g.key);
      if (scopeKeys.has(normalizedKey)) {
        if (g.value !== boundValue) {
          return false;
        }
        matchedScopeGroup = true;
      }
    }
    return !requireScopeGroup || matchedScopeGroup;
  };
  let droppedCount = 0;
  const scoped = calculations.map((calc) => {
    const aggregates = calc.aggregates.filter((agg) => {
      const keep = isAllowedGroups(agg.groups);
      if (!keep) droppedCount++;
      return keep;
    });
    const series = calc.series.flatMap((bucket) => {
      const data = bucket.data.filter((point) => {
        const keep = isAllowedGroups(point.groups);
        if (!keep) droppedCount++;
        return keep;
      });
      if (bucket.data.length > 0 && data.length === 0) {
        return [];
      }
      return [{ ...bucket, data }];
    });
    return {
      ...calc,
      aggregates,
      series,
    };
  });

  return {
    calculations: scoped,
    droppedCount,
  };
}

/**
 * Enforces declarative `confinement.modePolicies` before issuing an upstream
 * call (for example rejecting unscoped trace summaries or any view outside
 * `allowedViews` when resource-bound).
 */
export function assertConfinementModeAllowed(
  mode: string,
  boundValue: string | undefined,
  confinement: GatekeeperConfinementSpec,
  rejectMessage?: string,
): void {
  if (boundValue === undefined) return;
  const policies = confinement.modePolicies;
  if (policies?.allowedViews && !policies.allowedViews.includes(mode)) {
    throw new Error(
      rejectMessage ??
        (mode === "traces"
          ? "Trace summaries are available only from an account-scoped observability binding."
          : `${mode} queries are available only from an account-scoped binding.`),
    );
  }
  if (mode === "traces" && policies?.traces === "reject-when-scoped") {
    throw new Error(
      rejectMessage ??
        "Trace summaries are available only from an account-scoped observability binding.",
    );
  }
}

/**
 * Returns true when an error message originated from the upstream provider and
 * must be withheld from telemetry logs to avoid echoing caller filter values into audits.
 */
export function shouldWithholdProviderErrorFromLogs(
  fromProvider: boolean,
  confinement: GatekeeperConfinementSpec,
): boolean {
  return fromProvider && confinement.redactFilterErrors;
}

/** Longest field name `summarizeConfinementFilter` copies into a description. */
const MAX_SUMMARIZED_KEY_LENGTH = 64;

/**
 * Produces a bounded, value-free summary of a caller filter tree for observation audit descriptions
 * (emitting only grammar field names and operators so queue entries cannot become an exfiltration channel).
 */
export function summarizeConfinementFilter<TOperation extends string = string>(
  filter?: ConfinementFilter<TOperation>,
  maxConditions = 5,
): string {
  if (!filter) return "none";
  const conditions: string[] = [];
  const pending: ConfinementFilter<TOperation>[] = [filter];
  let combination = "";
  while (pending.length > 0 && conditions.length <= maxConditions) {
    const current = pending.shift()!;
    if (current.kind === "group") {
      combination = current.filterCombination;
      pending.push(...current.filters);
    } else {
      // The field name is the caller's own string, so it is cut here; the
      // condition count alone does not bound what reaches the queue entry.
      conditions.push(`${current.key.slice(0, MAX_SUMMARIZED_KEY_LENGTH)} ${current.operation}`);
    }
  }
  const shown = conditions.slice(0, maxConditions);
  const overflow = conditions.length > shown.length || pending.length > 0;
  return `${shown.join(combination === "or" ? " or " : ", ")}${overflow ? ", ..." : ""}`;
}
