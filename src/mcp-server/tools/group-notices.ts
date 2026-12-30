/**
 * @fileoverview What `openalex_analyze_trends` says about a page of groups: its order, what it
 * leaves out, and where to go next. A plain group_by and OpenAlex's query object order and cut their
 * groups by different rules, so each has its own reading of a page.
 * @module mcp-server/tools/group-notices
 */

import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { joinNotices } from '@/mcp-server/tools/record-page.js';
import {
  type GroupByField,
  type GroupOrder,
  groupByFieldName,
  isBooleanGroupBy,
  returnsEveryGroup,
} from '@/services/openalex/group-by.js';
import { isUncomputedField } from '@/services/openalex/grouped-measures.js';
import type {
  AnalyzeResult,
  EntityType,
  Measure,
  MeasureStat,
  MeasureValue,
  MeasureValues,
} from '@/services/openalex/types.js';

/** Upstream cursors can wrap even after a short page; callers own the stopping decision. */
export const KEY_ORDER_GUIDANCE =
  "OpenAlex can wrap a key-ordered walk to earlier groups. Stop when a page's first key repeats an earlier key, or when a page is short or empty.";

/**
 * The same for a walk through the query object, which never wraps and ends at a null cursor. A page
 * holds the groups of one stretch of keys that reach the minimum size, so it can hold few or none
 * with more to come (6 of 50 asked for, live, 2026-12-29).
 */
export const MEASURED_WALK_GUIDANCE =
  'Send the same `measures` and `min_count` with every cursor. Only a null `next_cursor` ends the walk: under `min_count`, a page can be short or empty before the end.';

/** Disclosure for a `cursor` on a field OpenAlex serves whole (see `resolveGroupOrder`). */
const CURSOR_NOT_APPLIED_NOTICE =
  '`cursor` was not applied: OpenAlex returns every group of this group_by on one page, in count order, so there is no further page.';

/** A group as `format()` and the notices read it, at any level of the output tree. */
export interface RenderGroup {
  count: number;
  groups?: readonly RenderGroup[] | undefined;
  is_unknown?: true | undefined;
  key: string;
  key_display_name: string | null;
  measures?: MeasureValues | undefined;
  metric?: MeasureValue | undefined;
}

/** The request a page answers, as far as its notices depend on it. */
export interface GroupPageRequest {
  cursor: string | undefined;
  echo: string;
  entityType: EntityType;
  fields: readonly GroupByField[];
  minCount: number | undefined;
  order: GroupOrder;
  perPage: number;
  rankBy: Measure | undefined;
  /** The caller's `cursor` was left out of the request (see `resolveGroupOrder`). */
  unsentCursor: boolean;
}

/** An empty first page: the filters matched nothing, or nothing with a value for the grouped field. */
const noGroups = (echo: string): string =>
  `No groups returned for ${escapeMarkdown(echo)}. Try removing filters or grouping by a different field.`;

/**
 * What a complete page of a plain group_by means: that nothing matched or the walk is over, how its
 * groups are ordered, and which groups it leaves out. Each sentence takes the page as everything
 * OpenAlex has for the request, so none is true of a page it stopped early (`meta.timed_out`).
 */
export function completePageNotices(
  { groups, meta }: AnalyzeResult,
  { cursor, echo, entityType, fields, order, perPage, rankBy, unsentCursor }: GroupPageRequest,
): string[] {
  const notices: (string | undefined)[] = [];
  // An empty page on a `cursor` continuation means the key-ascending traversal already
  // enumerated every group, so there is nothing left to remove or regroup. On a first call (`*`
  // opens a walk), or beside a cursor that was not sent, the same shape can still be an honest
  // zero — including the all-values-unknown case, where `count` is nonzero but every matched
  // entity is null for the grouped field.
  // A notice is authored Markdown, so the caller text the echo repeats is escaped in it.
  if (groups.length === 0) {
    notices.push(
      cursor === undefined || cursor === '*' || unsentCursor
        ? noGroups(echo)
        : `Pagination exhausted for ${escapeMarkdown(echo)} — the previous page held the last group, so this one came back empty. Stop paging rather than removing filters or regrouping.`,
    );
  }
  switch (order.kind) {
    case 'key_walk':
      // A cursor selects key order regardless of `order`; upstream can wrap without suppressing it.
      notices.push(
        groups.length === 0
          ? KEY_ORDER_GUIDANCE
          : `Showing ${groups.length} groups in key-ascending order. ${KEY_ORDER_GUIDANCE}${meta.next_cursor ? ' Otherwise, pass the returned `next_cursor` to continue the traversal.' : ''}`,
      );
      break;
    case 'key_sort':
      if (groups.length > 0) {
        notices.push(
          `Showing ${groups.length} top-level groups in key-ascending order, every nested level key-ascending too. A multi-field group_by returns one page: no further page exists, and groups past per_page (${perPage}) at any level are not returned.`,
        );
      }
      break;
    case 'count':
      if (unsentCursor) notices.push(CURSOR_NOT_APPLIED_NOTICE);
      notices.push(countTruncationNotice(groups, perPage, fields));
      break;
    case 'rank': {
      const toMeasure = rankBy && measuresAdvice(entityType, rankBy, fields);
      // A group_by OpenAlex does not rank by comes back in count order, with no metric.
      if (groups[0] !== undefined && groups[0].metric === undefined) {
        notices.push(
          `OpenAlex returned no ${escapeMarkdown(order.metricName)} for this group_by, so the groups are not ranked by it: they come back in count order, with no metric.`,
          toMeasure && `${toMeasure} to rank them by it.`,
          countTruncationNotice(groups, perPage, fields),
        );
      } else {
        notices.push(rankNotice(groups, perPage, order.metricName, order.stat, fields, toMeasure));
      }
      break;
    }
    default:
      order satisfies never;
  }

  if (groups.length > perPage) {
    notices.push(
      `OpenAlex ignored per_page (${perPage}) for this group_by and returned all ${groups.length} groups, with none omitted.`,
    );
  }
  return notices.filter((notice) => notice !== undefined);
}

/** Fields besides the version ones that OpenAlex counts groups of and computes no statistic over. */
const UNMEASURED_GROUP_BY_FIELDS: ReadonlySet<string> = new Set([
  'apc_paid.value_usd',
  'cited_by_percentile_year.max',
  'cited_by_percentile_year.min',
  'collection',
  'hierarchy_level',
  'mag_only',
  'summary_stats.2yr_mean_citedness',
]);

/**
 * Whether `measures` refuses a group_by of this field (`upstream_unmeasured_group_by`). A sweep of
 * every groupable field on all nine entity types found no other (`POST /query`, live, 2026-12-29).
 */
function isUnmeasuredGroupBy(entityType: EntityType, field: string): boolean {
  const name = groupByFieldName(field);
  return (
    name.endsWith('version') ||
    UNMEASURED_GROUP_BY_FIELDS.has(name) ||
    (entityType === 'authors' && name === 'awards_count')
  );
}

/**
 * The start of a sentence that sends a ranking OpenAlex gave no value for to `measures`, which
 * computes fields and groups that a ranking alone does not. Undefined where `measures` fails too.
 */
function measuresAdvice(
  entityType: EntityType,
  rankBy: Measure,
  fields: readonly GroupByField[],
): string | undefined {
  if (isUncomputedField(entityType, rankBy.field)) return;
  if (fields.some(({ field }) => isUnmeasuredGroupBy(entityType, field))) return;
  return fields.some(({ includeUnknown }) => includeUnknown)
    ? 'Drop include_unknown and pass the same field and stat in `measures` too'
    : 'Pass the same field and stat in `measures` too';
}

/**
 * The truncation notice for a page in count order. Undefined when no level is full, and on a
 * field whose one page holds every group, where a full page omits none.
 */
function countTruncationNotice(
  groups: readonly RenderGroup[],
  perPage: number,
  fields: readonly GroupByField[],
): string | undefined {
  if (returnsEveryGroup(fields)) return;
  return fields.length > 1
    ? nestedTruncationNotice(groups, perPage)
    : topTruncationNotice(groups, perPage);
}

/**
 * The count-order notice for a full single-field page. The omitted groups all have counts ≤ the
 * smallest group shown, so the gap is bounded even though OpenAlex exposes no total group count.
 */
function topTruncationNotice(groups: readonly RenderGroup[], perPage: number): string | undefined {
  if (groups.length === 0 || groups.length !== perPage) return;
  const smallestCount = groups[groups.length - 1]?.count ?? 0;
  return `Showing the top ${groups.length} groups by count. Smallest shown has count = ${smallestCount}; any omitted group has count ≤ ${smallestCount}. Narrow with \`filters\`, raise \`per_page\` (max 200), or enumerate all with \`order: "key"\`.`;
}

/**
 * The count-order notice for a multi-field page: the top level bounds its omitted groups as a
 * single field does, and `per_page` caps every nested list too, so one holding `perPage` groups
 * may omit smaller ones. Undefined when no level is full. No key-order advice: a multi-field
 * group_by has no cursor walk to enumerate with.
 */
function nestedTruncationNotice(
  groups: readonly RenderGroup[],
  perPage: number,
): string | undefined {
  const topFull = groups.length > 0 && groups.length === perPage;
  if (!topFull && !groups.some((g) => holdsFullList(g, perPage))) return;
  const nestedCap = `Each nested level is ${topFull ? 'also ' : ''}capped at per_page (${perPage}) by count, so a nested list of ${perPage} groups may omit smaller ones. Narrow with \`filters\` or raise \`per_page\` (max 200).`;
  if (!topFull) return nestedCap;
  const smallestCount = groups[groups.length - 1]?.count ?? 0;
  return `Showing the top ${perPage} groups by count. Smallest shown has count = ${smallestCount}; any omitted top-level group has count ≤ ${smallestCount}. ${nestedCap}`;
}

/**
 * Statistics under which a ranked group_by lists a group whose value is null ahead of every value.
 * Under `max` it lists such a group after every value, and a `sum` is 0 rather than null (live,
 * 2026-12-05). The query object lists one last under every statistic (live, 2026-12-29).
 */
const NULLS_FIRST_STATS: ReadonlySet<MeasureStat> = new Set(['mean', 'min']);

/**
 * A sibling list the statistic does not order: its groups all carry one value, which is null where
 * none of their entities has one, or one value across two or more groups. A ranked group_by serves
 * such a list in key order. Undefined for a list the statistic orders, or one whose groups carry no
 * metric.
 */
export function unrankedBy(
  groups: readonly RenderGroup[],
): Pick<MeasureValue, 'value'> | undefined {
  const value = groups[0]?.metric?.value;
  if (value === undefined || (value !== null && groups.length < 2)) return;
  return groups.every((g) => g.metric?.value === value) ? { value } : undefined;
}

/** Every list nested under `groups`, at any depth. */
function nestedLists(groups: readonly RenderGroup[]): (readonly RenderGroup[])[] {
  return groups.flatMap((g) => (g.groups ? [g.groups, ...nestedLists(g.groups)] : []));
}

/**
 * The notice for a rank_by page. OpenAlex serves a ranked aggregation as one page — the top
 * `perPage` groups by the statistic at every level — so a full level omits lower-ranked groups,
 * bounded by the last value shown, except on a true/false field, whose page holds every group
 * (`returnsEveryGroup`). A top level whose groups all lack the statistic is not ranked
 * at all, nor is one whose groups all tie; a nested list of null groups is in key order too, and
 * under mean and min it can hold them ahead of groups that have a value. `toMeasure` opens the
 * advice for a page with no value (`measuresAdvice`). Undefined when nothing needs saying.
 */
function rankNotice(
  groups: readonly RenderGroup[],
  perPage: number,
  metricName: string,
  stat: MeasureStat,
  fields: readonly GroupByField[],
  toMeasure: string | undefined,
): string | undefined {
  const name = escapeMarkdown(metricName);
  const multiField = fields.length > 1;
  // OpenAlex returns an unranked true/false field as true, then false, which is not key order.
  const trueFalse = fields.every(({ field }) => isBooleanGroupBy(field));
  const nullsFirst = NULLS_FIRST_STATS.has(stat);
  // Only `max` lists null groups after the values, so only there can an omitted group lack one.
  const orNull = stat === 'max' ? ' or null' : '';
  const topFull = groups.length > 0 && groups.length === perPage && !returnsEveryGroup(fields);
  const advice = 'Narrow with `filters` or raise `per_page` (max 200).';
  const top = unrankedBy(groups);
  if (top?.value === null) {
    // A null parent has null children, so every nested level is unranked too.
    const unranked = `OpenAlex returned no ${name} value for any group on this page, so the groups are not ranked by it${trueFalse ? '' : ": they come back in OpenAlex's key order"}.`;
    if (nullsFirst && topFull) {
      const mayFollow = `Under ${stat}, OpenAlex lists groups without a value ahead of every value, so groups that have one may follow past per_page (${perPage}).`;
      return joinNotices([
        unranked,
        mayFollow,
        toMeasure
          ? `${toMeasure}: that lists groups without a value last, and computes some fields a ranking alone does not.`
          : advice,
      ]);
    }
    return joinNotices([
      unranked,
      toMeasure
        ? `A ranking alone gets no mean, min, or max of some fields, and a sum of 0. ${toMeasure}, which computes them.`
        : 'No group has one: OpenAlex computes no mean, min, or max of some fields, and sums them as 0. Rank by another number field.',
    ]);
  }
  const nested = nestedLists(groups);
  const nestedFull = nested.some((list) => list.length === perPage);
  const nullLists = nested.filter((list) => unrankedBy(list)?.value === null);
  const sentences: (string | undefined)[] = [];
  if (top !== undefined) {
    sentences.push(
      `Every group on this page has ${name} = ${top.value}, so they tie and ${trueFalse ? 'are' : "come back in OpenAlex's key order,"} not ranked by it.`,
      top.value === 0 && stat === 'sum'
        ? `OpenAlex sums a field it does not aggregate as 0 on every group, so this 0 may not be a real total.${toMeasure ? ` ${toMeasure} for the real one.` : ''}`
        : undefined,
      topFull
        ? `A ranked page has no continuation; any omitted ${multiField ? 'top-level ' : ''}group has ${name} ≤ ${top.value}${orNull}.`
        : undefined,
    );
  } else {
    const leadingNulls = groups.findIndex((g) => g.metric?.value !== null);
    const lowest = groups[groups.length - 1]?.metric?.value;
    sentences.push(
      topFull
        ? `Showing the top ${perPage} groups by ${name}, descending; a ranked page has no continuation, so lower-ranked groups are not returned.`
        : undefined,
      leadingNulls > 0
        ? `The first ${leadingNulls} groups have a null ${name}: under ${stat}, OpenAlex lists groups without a value ahead of every value.`
        : undefined,
    );
    if (topFull) {
      // A page that has values and ends on a null lists its nulls last, so the rest are null too.
      sentences.push(
        typeof lowest === 'number'
          ? `Lowest shown has ${name} = ${lowest}; any omitted ${multiField ? 'top-level ' : ''}group has ${name} ≤ ${lowest}${orNull}.`
          : `The last group shown has a null ${name}, after the groups with a value, so the omitted groups have no value either.`,
      );
    }
  }
  if (multiField && (topFull || nestedFull)) {
    sentences.push(
      `Each nested level is ${topFull ? 'also ' : ''}ranked by ${name} and capped at per_page (${perPage}), so a nested list of ${perPage} groups may omit lower-ranked ones.`,
    );
  }
  if (nullLists.length > 0) {
    const one = nullLists.length === 1;
    sentences.push(
      `${nullLists.length} nested ${one ? 'list holds' : 'lists hold'} only groups with a null ${name}, in OpenAlex's key order, not ranked by it.`,
      nullsFirst && nullLists.some((list) => list.length === perPage)
        ? `Under ${stat}, OpenAlex lists groups without a value first, so a full one may leave out groups that have a value.`
        : undefined,
    );
  }
  if (topFull || nestedFull) sentences.push(advice);
  return joinNotices(sentences);
}

/** Whether any list nested under `group`, at any depth, holds `perPage` groups. */
function holdsFullList(group: RenderGroup, perPage: number): boolean {
  return (
    group.groups !== undefined &&
    (group.groups.length === perPage || group.groups.some((g) => holdsFullList(g, perPage)))
  );
}

/**
 * The order of a query-object page, and what that order says of every group after `last`, the last
 * top-level group it shows.
 */
function orderAndBound(order: GroupOrder, last: RenderGroup): { bound: string; by: string } {
  switch (order.kind) {
    case 'count':
      return { by: 'by count', bound: `count ≤ ${last.count}` };
    case 'key_sort':
    case 'key_walk':
      return { by: 'in key order', bound: 'a later key' };
    case 'rank': {
      const name = escapeMarkdown(order.metricName);
      const value = last.metric?.value ?? null;
      // A sum or a percentage is never null; under the others a group without a value comes last.
      const orNone = order.stat === 'sum' || order.stat === 'percent' ? '' : ', or no value';
      return {
        by: `by ${name}, descending`,
        bound: value === null ? `no ${name} value` : `${name} ≤ ${value}${orNone}`,
      };
    }
    default:
      return order satisfies never;
  }
}

const eitherOf = new Intl.ListFormat('en', { type: 'disjunction' });

/** What a page of the query object leaves out, and how to get it. Undefined when it has everything. */
function omissionNotice(
  { coverage, groups }: AnalyzeResult,
  { fields, order, perPage }: GroupPageRequest,
): string | undefined {
  const last = groups.at(-1);
  if (coverage === undefined || last === undefined) return;
  const { cutLists, estimated, omittedGroups, partialNesting } = coverage;
  if (omittedGroups === 0 && cutLists === 0 && !partialNesting) return;

  const severalFields = fields.length > 1;
  const kind = severalFields ? 'top-level groups' : 'groups';
  const { bound, by } = orderAndBound(order, last);
  let top: string | undefined;
  if (omittedGroups === null) {
    top = `Showing the first ${groups.length} ${kind} ${by}; more are left out, each with ${bound}.`;
  } else if (omittedGroups > 0) {
    const total = groups.length + omittedGroups;
    top = `Showing the first ${groups.length} of ${estimated ? 'about ' : ''}${total} ${kind} ${by}; ${estimated ? 'the rest' : `the ${omittedGroups} left out`} each have ${bound}.`;
  }
  const one = cutLists === 1;
  const nested =
    cutLists === 0
      ? undefined
      : `${cutLists} nested ${one ? 'list' : 'lists'} held more than per_page (${perPage}) groups and ${one ? 'was' : 'were'} cut to the first ${perPage}.`;
  if (partialNesting) {
    return joinNotices([
      top,
      nested,
      'This cross-tab is too large for OpenAlex to return whole, so a nested list of any length may be cut short. Narrow `filters` or group by fewer fields; a higher `min_count` can also make it fit.',
    ]);
  }
  const ways = ['narrow `filters`'];
  if (perPage < 200) ways.push('raise `per_page` (max 200)');
  if (!severalFields && order.kind === 'count') ways.push('walk every group with `order: "key"`');
  return joinNotices([top, nested, `To see the rest, ${eitherOf.format(ways)}.`]);
}

/**
 * What a complete page of the query object means. OpenAlex says whether it left groups out, lists a
 * group without a value last under every statistic, and ends a key walk at a null cursor, so none of
 * a plain group_by's warnings about guessing those from the page apply.
 */
export function measuredPageNotices(result: AnalyzeResult, request: GroupPageRequest): string[] {
  const { groups, meta } = result;
  const { cursor, echo, minCount, order, perPage, unsentCursor } = request;
  const notices: (string | undefined)[] = [];
  if (unsentCursor) notices.push(CURSOR_NOT_APPLIED_NOTICE);

  if (groups.length === 0) {
    if (meta.next_cursor) {
      notices.push(
        `This page holds no groups, and the walk is not over: pass the returned \`next_cursor\` to continue. ${MEASURED_WALK_GUIDANCE}`,
      );
    } else if (cursor !== undefined && cursor !== '*' && !unsentCursor) {
      notices.push(
        `The walk for ${escapeMarkdown(echo)} is over: no group is left past this cursor. Stop paging rather than removing filters or regrouping.`,
      );
    } else {
      notices.push(
        minCount !== undefined && meta.count > 0
          ? `No group reaches min_count (${minCount}) for ${escapeMarkdown(echo)}. Lower min_count; if there are still none, no matching entity has a value for the grouped field.`
          : noGroups(echo),
      );
    }
    return notices.filter((notice) => notice !== undefined);
  }

  if (order.kind === 'key_walk') {
    notices.push(
      meta.next_cursor
        ? `Showing ${groups.length} groups in key-ascending order. Pass the returned \`next_cursor\` to continue. ${MEASURED_WALK_GUIDANCE}`
        : `Showing ${groups.length} groups in key-ascending order. This page ends the walk.`,
    );
  }
  if (order.kind === 'rank') {
    const name = escapeMarkdown(order.metricName);
    const top = unrankedBy(groups);
    if (top?.value === null) {
      notices.push(`No group has a ${name} value, so the groups are not ranked by it.`);
    } else if (top) {
      notices.push(`Every group on this page has ${name} = ${top.value}, so they tie.`);
    }
  }
  notices.push(omissionNotice(result, request));
  // A field whose every group fits one page (true/false, a continent) takes no smaller one.
  if (groups.length > perPage) {
    notices.push(
      `per_page (${perPage}) does not apply to this group_by: OpenAlex returns all its groups on one page${minCount === undefined ? '' : ', and those that reach min_count are here'}.`,
    );
  }
  return notices.filter((notice) => notice !== undefined);
}
