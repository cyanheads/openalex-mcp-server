/**
 * @fileoverview Groups with statistics or a minimum size, which OpenAlex answers only through its
 * query object: from an aggregation's parameters to that query, and from its answer to the group
 * shape of a plain `group_by`. The upstream behavior stated here was measured live on 2026-12-29.
 * @module services/openalex/grouped-measures
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { invalidParams, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

import {
  type GroupOrder,
  isBooleanGroupBy,
  measureName,
  parseGroupBy,
  resolveGroupOrder,
  returnsEveryGroup,
} from './group-by.js';
import { countdown, type OpenAlexClient } from './openalex-client.js';
import { normalizeProviderValue } from './provider-text.js';
import {
  checkQueryObject,
  type QueryObject,
  type QueryObjectFilter,
  type QueryObjectMeasure,
  type QueryObjectSplit,
  runQueryObject,
  translateToQueryObject,
} from './query-object.js';
import type {
  AnalyzeParams,
  AnalyzeResult,
  EntityType,
  GroupCoverage,
  GroupRecord,
  Measure,
  MeasureValue,
  MeasureValues,
} from './types.js';

/**
 * The most groups OpenAlex puts on a page of one field, and the most innermost groups it sends of a
 * several-field answer it does not return whole.
 */
const MAX_PER_PAGE = 200;

/**
 * Statistics of a work's source that OpenAlex lists as number columns of works and fails to compute:
 * HTTP 500 under every statistic, alone or beside others.
 */
const UNCOMPUTED_WORKS_FIELDS: ReadonlySet<string> = new Set([
  'primary_location.source.summary_stats.2yr_mean_citedness',
  'primary_location.source.summary_stats.h_index',
]);

/**
 * group_by names a plain `group_by` narrows to one type of source, with the filter that counts the
 * works it counts: `journal` those whose primary source is a journal, `repository` those with a copy
 * in one. The query object groups every work by every source under both.
 */
const SOURCE_TYPE_FILTERS: ReadonlyMap<string, QueryObjectFilter> = new Map([
  ['journal', { column_id: 'primary_location.source.type', value: 'journal' }],
  ['repository', { column_id: 'locations.source.type', value: 'repository' }],
]);

/**
 * ID fields whose groups a plain `group_by` gives a null label, where the query object repeats the
 * key. A field such as `ids.openalex` is labelled with its key on both.
 */
const UNLABELLED_FIELDS: ReadonlySet<string> = new Set(['awards.id']);

/** Whether an aggregation asks for something only the query object computes. */
export function usesQueryObject({
  measures = [],
  minCount,
  rankBy,
}: Pick<AnalyzeParams, 'measures' | 'minCount' | 'rankBy'>): boolean {
  return (
    measures.length > 0 ||
    minCount !== undefined ||
    rankBy?.stat === 'median' ||
    rankBy?.stat === 'percent'
  );
}

/** Whether OpenAlex fails to compute any statistic of this field (see `UNCOMPUTED_WORKS_FIELDS`). */
export function isUncomputedField(entityType: EntityType, field: string): boolean {
  return entityType === 'works' && UNCOMPUTED_WORKS_FIELDS.has(field);
}

/**
 * Whether the server applies the minimum group size to this field. OpenAlex answers a condition on
 * the size of a continent group, and of most true/false ones, with HTTP 500; it always sends every
 * group of both.
 */
function floorsLocally(field: string): boolean {
  return returnsEveryGroup([{ field, includeUnknown: false }]);
}

/** One group_by field as a level of the query object, with the conditions its groups must meet. */
function splitBy(field: string, minCount: number | undefined): QueryObjectSplit {
  const conditions: Record<string, unknown>[] = [];
  if (minCount !== undefined && !floorsLocally(field)) {
    conditions.push({ measure: 'count', operator: '>=', value: minCount });
  }
  // A work with a copy in a repository has other locations too, in sources of any type. OpenAlex
  // charges a second list for this condition, which `journal` does without: a work has one primary
  // source, so the filter alone leaves only journals.
  if (field === 'repository') conditions.push({ column_id: 'type', value: 'repository' });

  const [first, ...rest] = conditions;
  if (first === undefined) return { column_id: field };
  return {
    column_id: field,
    where: rest.length === 0 ? first : { join: 'and', filters: conditions },
  };
}

/** A 200 this server cannot read as the groups and statistics it asked for. */
function unreadableAnswer(missing: string): McpError {
  return serviceUnavailable(`OpenAlex answered a grouped query without ${missing}.`, {
    path: '/',
    reason: 'upstream_unavailable',
  });
}

/**
 * Translate the filters, failing a value OpenAlex's translator refuses under a reason of its own. A
 * plain `group_by` takes several such values (a negated range, a range in a `|` list, a continent by
 * name, a goal by URL), so the fix is another spelling, not another filter.
 */
async function translateFilters(
  ...args: Parameters<typeof translateToQueryObject>
): Promise<QueryObject> {
  try {
    return await translateToQueryObject(...args);
  } catch (error) {
    if (error instanceof McpError && error.data?.reason === 'upstream_invalid_params_other') {
      throw invalidParams(
        error.message,
        { ...error.data, reason: 'filter_not_translated' },
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * The sort for an order, or undefined for a key walk, which OpenAlex refuses beside one. A sort
 * knows a statistic only by OpenAlex's own name for its column, which `rankColumn` is.
 */
function sortFor(order: GroupOrder, rankColumn: string | undefined): QueryObject['sort_by'] {
  switch (order.kind) {
    case 'count':
      return [{ column_id: 'count', direction: 'desc' }];
    case 'key_sort':
      return [{ column_id: 'key', direction: 'asc' }];
    case 'key_walk':
      return;
    case 'rank': {
      if (rankColumn === undefined) throw unreadableAnswer('a name for the ranked field');
      const key = measureName({ field: rankColumn, stat: order.stat });
      return [{ column_id: key, direction: 'desc' }];
    }
    default:
      return order satisfies never;
  }
}

/** A group of the answer, each statistic beside its count. */
interface GroupRow extends Record<string, unknown> {
  count: number;
  groups?: GroupRow[];
  key: string;
  key_display_name: string | null;
}

/** The answer to a query object with `group_by`. */
interface GroupedAnswer {
  group_by?: GroupRow[];
  meta: {
    count: number;
    /**
     * Every top-level group that meets the conditions, sent or not; null when OpenAlex has no total.
     * An estimate: 605 for a list whose walk holds 606.
     */
    groups_count?: number | null;
    measures?: { key: string }[];
    /** OpenAlex has groups it did not send. */
    more_groups?: boolean;
    next_cursor?: string | null;
    timed_out?: boolean;
  };
  summary?: { all?: Record<string, unknown> };
}

/** What a grouped query asked for, as far as reading its answer depends on it. */
interface GroupedRequest {
  fields: readonly string[];
  /** The statistics to return as each group's `measures`. */
  measures: ReadonlySet<string>;
  minCount: number | undefined;
  /** Every statistic asked for, in the order of the query's `calculate` after its count. */
  names: readonly string[];
  perPage: number;
  /** Where in `names` the ranking's statistic is; -1 without a ranking. */
  rankIndex: number;
}

/** The label a plain `group_by` gives a group: a true/false one gets its key, not words. */
function labelOf(field: string, row: GroupRow): string | null {
  if (isBooleanGroupBy(field)) return row.key;
  if (UNLABELLED_FIELDS.has(field) && row.key_display_name === row.key) return null;
  return normalizeProviderValue(row.key_display_name);
}

const byStatistic = (values: readonly MeasureValue[]): MeasureValues =>
  Object.fromEntries(values.map(({ name, value }) => [name, value]));

/**
 * The groups, whole-set statistics, and coverage of an answer. OpenAlex sends every group of a
 * several-field answer whatever `per_page` says, so each of its levels is cut to `perPage` here, and
 * it keys a statistic by its own name for the column, which `meta.measures` lists in the order asked.
 */
function readGroups(
  { group_by: rows = [], meta, summary }: GroupedAnswer,
  { fields, measures, minCount, names, perPage, rankIndex }: GroupedRequest,
): { coverage: GroupCoverage; groups: GroupRecord[]; summary?: MeasureValues } {
  const severalFields = fields.length > 1;
  const valuesOf = (row: Record<string, unknown>): MeasureValue[] =>
    names.map((name, i) => {
      const key = meta.measures?.[i + 1]?.key;
      const value = key === undefined ? undefined : row[key];
      if (typeof value === 'number' || typeof value === 'string' || value === null) {
        return { name, value };
      }
      throw unreadableAnswer(`the ${name} it was asked for`);
    });
  const largeEnough = (level: readonly GroupRow[], field: string) =>
    minCount !== undefined && floorsLocally(field)
      ? level.filter((row) => row.count >= minCount)
      : level;

  let cutLists = 0;
  const readLevel = (level: readonly GroupRow[], [field = '', ...inner]: readonly string[]) =>
    level.map((row): GroupRecord => {
      const values = valuesOf(row);
      const metric = values[rankIndex];
      const nested = row.groups && largeEnough(row.groups, inner[0] ?? '');
      if (nested && nested.length > perPage) cutLists += 1;
      return {
        key: row.key,
        key_display_name: labelOf(field, row),
        count: row.count,
        ...(metric && { metric }),
        ...(measures.size > 0 && {
          measures: byStatistic(values.filter(({ name }) => measures.has(name))),
        }),
        ...(nested && { groups: readLevel(nested.slice(0, perPage), inner) }),
      };
    });

  const kept = largeEnough(rows, fields[0] ?? '');
  const shown = severalFields ? kept.slice(0, perPage) : kept;
  const partial = meta.more_groups === true;
  let unsent: number | null = 0;
  if (partial) {
    unsent = typeof meta.groups_count === 'number' ? meta.groups_count - rows.length : null;
    // On one field OpenAlex holds back groups of that field alone, so a total that leaves none is wrong.
    if (unsent !== null && unsent < 1) unsent = severalFields ? 0 : null;
  }
  return {
    groups: readLevel(shown, fields),
    ...(names.length > 0 && { summary: byStatistic(valuesOf(summary?.all ?? {})) }),
    coverage: {
      cutLists,
      estimated: partial,
      omittedGroups: unsent === null ? null : unsent + kept.length - shown.length,
      partialNesting: severalFields && partial,
    },
  };
}

/**
 * Aggregate through the query object. `filter` is the filter string a plain `group_by` would send,
 * and `view` its works-view parameters.
 *
 * Two free requests run side by side: one translates the filter, and one has OpenAlex name and check
 * the fields, in a refusal that stays readable however long the filter is. A third computes the
 * groups at a list's price. The check leaves out the minimum size: it has no filter, so OpenAlex
 * would estimate that condition over the whole catalog and refuse the query as too slow.
 *
 * Past a size it does not document, OpenAlex sends only the first 200 innermost groups of a
 * several-field answer, which can all lie in one outer group: 12,969 came back whole, and works by
 * country and year, 22,114, did not. `per_page` stays at its cap there, to get as many as it sends.
 */
export async function analyzeWithMeasures(
  client: OpenAlexClient,
  params: AnalyzeParams,
  { filter, view }: { filter: string | undefined; view: Record<string, string> },
  ctx: Context,
  { deadlineMs }: { deadlineMs: number },
): Promise<AnalyzeResult> {
  const timeLeft = countdown(deadlineMs);
  const { entityType, minCount, perPage = MAX_PER_PAGE, rankBy } = params;
  const parsed = parseGroupBy(params.groupBy, false);
  const fields = parsed.map(({ field }) => field);
  const severalFields = fields.length > 1;
  const order = resolveGroupOrder(parsed, params);
  if (severalFields && order.kind === 'key_walk') {
    // OpenAlex ignores it here, where it refuses it on a plain group_by, and answers with every group.
    throw invalidParams('Cursor pagination is not supported with several group_by fields.', {
      reason: 'upstream_invalid_params_other',
    });
  }

  const requested = [...(params.measures ?? []), ...(rankBy ? [rankBy] : [])];
  const byName = new Map<string, Measure>(requested.map((m) => [measureName(m), m]));
  const names = [...byName.keys()];
  const rankIndex = rankBy ? names.indexOf(measureName(rankBy)) : -1;
  const groupBy = fields.map((field) => splitBy(field, minCount));
  const calculate: QueryObjectMeasure[] = [
    { measure: 'count' },
    ...[...byName.values()].map(({ field, stat }) => ({ measure: stat, column_id: field })),
  ];

  const { corpus, ...urlView } = view;
  const [start, checked]: [QueryObject, QueryObject | undefined] = await Promise.all([
    filter === undefined && corpus === undefined
      ? { get_rows: entityType }
      : translateFilters(client, { entityType, filter, corpus }, ctx, { deadlineMs }),
    names.length === 0
      ? undefined
      : checkQueryObject(
          client,
          {
            get_rows: entityType,
            group_by: fields.map((column_id) => ({ column_id })),
            calculate,
          },
          ctx,
          { deadlineMs },
        ),
  ]);

  const sourceTypes =
    entityType === 'works' ? fields.flatMap((field) => SOURCE_TYPE_FILTERS.get(field) ?? []) : [];
  const sort = sortFor(order, checked?.calculate?.[rankIndex + 1]?.column_id);
  const answer = (await runQueryObject(
    client,
    {
      oqo: {
        ...start,
        ...(sourceTypes.length > 0 && {
          filter_rows: [...(start.filter_rows ?? []), ...sourceTypes],
        }),
        group_by: groupBy,
        calculate,
        ...(sort && { sort_by: sort }),
      },
      params: {
        ...urlView,
        per_page: String(severalFields ? MAX_PER_PAGE : perPage),
        ...(order.kind === 'key_walk' && { cursor: order.cursor }),
      },
    },
    ctx,
    { deadlineMs: timeLeft() },
  )) as GroupedAnswer;
  if (answer.group_by === undefined) {
    throw serviceUnavailable(
      `OpenAlex returned no groups for a grouped query (group_by=${params.groupBy})`,
      { path: '/', reason: 'upstream_missing_group_by' },
    );
  }

  const { coverage, groups, summary } = readGroups(answer, {
    fields,
    measures: new Set(params.measures?.map(measureName)),
    minCount,
    names,
    perPage,
    rankIndex,
  });
  return {
    meta: {
      count: answer.meta.count,
      groups_count: groups.length,
      next_cursor: answer.meta.next_cursor ?? null,
      ...(answer.meta.timed_out === true && { timed_out: true as const }),
    },
    groups,
    ...(summary && { summary }),
    ...(order.kind !== 'key_walk' && { coverage }),
  };
}
