 /**
  * Defense-in-depth resource scoping helpers.
  *
  * Enforces filter complexity bounds, field-alias normalization, fallback routing
  * for upstream endpoints that ignore filters, post-response row and aggregate
  * `groupBy` re-filtering with unfiltered-total suppression, mode restrictions,
  * and scrubbing echoed caller filter values from upstream errors.
  */

 import type {
   GatekeeperConfinementModePolicies,
   GatekeeperConfinementSpec,
 } from "./metadata/overlay-policy.js";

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

/** Minimum character length of caller filter needles redacted from upstream error prose. */
export const MIN_REDACTED_FILTER_VALUE_LENGTH = 3;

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
 * Returns true when an endpoint's upstream filters are unreliable and the
 * request is either resource-bound or carries a caller filter, requiring fallback
 * to a filter-honoring query endpoint.
 */
export function shouldUseConfinementFallback(
  boundValue: string | undefined,
  hasCallerFilter: boolean,
  confinement: GatekeeperConfinementSpec,
): boolean {
  return confinement.filterUnreliable && (boundValue !== undefined || hasCallerFilter);
}

/**
 * Re-filters response rows locally against the bound scope value. Any dropped
 * row indicates the upstream API failed to honor the scope filter; when
 * `confinement.postFilter.dropPoisonedCount` is enabled, `shouldDropCount` instructs
 * the caller to withhold unverified account-wide total counts.
 */
export function applyPostResponseRowFilter<T>(
  rows: readonly T[],
  boundValue: string | undefined,
  extractRowScope: (row: T) => string | undefined,
  confinement: GatekeeperConfinementSpec,
): PostResponseRowFilterResult<T> {
  if (boundValue === undefined || !confinement.postFilter) {
    return {
      rows: [...rows],
      droppedCount: 0,
      leakedValues: [],
      shouldDropCount: false,
    };
  }

  const kept: T[] = [];
  const leaked = new Set<string>();
  for (const row of rows) {
    const rowScope = extractRowScope(row);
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
    shouldDropCount: droppedCount > 0 && confinement.postFilter.dropPoisonedCount,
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

  const requireScopeGroup = options?.requireScopeGroup === true;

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
 * call (for example rejecting unscoped trace summaries when resource-bound).
 */
export function assertConfinementModeAllowed(
  mode: keyof GatekeeperConfinementModePolicies,
  boundValue: string | undefined,
  confinement: GatekeeperConfinementSpec,
  rejectMessage?: string,
): void {
  if (boundValue === undefined) return;
  if (confinement.modePolicies?.[mode] === "reject-when-scoped") {
    throw new Error(
      rejectMessage ??
        (mode === "traces"
          ? "Trace summaries are available only from an account-scoped observability binding."
          : `${String(mode)} queries are available only from an account-scoped binding.`),
    );
  }
}

/**
 * Collects distinct string values supplied by a caller in a filter tree (and
 * optional extra caller inputs such as search needles) for error-message redaction.
 */
export function collectConfinementFilterValues(
  expression?: ConfinementFilter,
  extraValues?: readonly (string | number | boolean | undefined)[],
): string[] {
  const values = new Set<string>();
  if (expression) {
    const stack: ConfinementFilter[] = [expression];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.kind === "group") {
        for (const child of current.filters) stack.push(child);
      } else if (typeof current.value === "string" && current.value.length > 0) {
        values.add(current.value);
      }
    }
  }
  if (extraValues) {
    for (const extra of extraValues) {
      if (typeof extra === "string" && extra.length > 0) {
        values.add(extra);
      }
    }
  }
  return [...values];
}

/**
 * Redacts caller-supplied filter string values from provider error messages
 * when `confinement.redactFilterErrors` is enabled.
 */
export function redactConfinementErrorMessage(
  message: string,
  callerValues: readonly string[],
  confinement: GatekeeperConfinementSpec,
): string {
  if (!confinement.redactFilterErrors || callerValues.length === 0) {
    return message;
  }
  const needles = new Set<string>();
  for (const value of callerValues) {
    if (value.length >= MIN_REDACTED_FILTER_VALUE_LENGTH) {
      needles.add(value);
    }
  }
  if (needles.size === 0) return message;

  // Replace longer needles first so substrings do not split outer matches.
  const sorted = [...needles].toSorted((a, b) => b.length - a.length);
  let redacted = message;
  for (const needle of sorted) {
    if (redacted.includes(needle)) {
      redacted = redacted.split(needle).join("[REDACTED]");
    }
  }
  return redacted;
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
