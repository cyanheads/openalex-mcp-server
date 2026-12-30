/**
 * @fileoverview group_by fields: parsing, OpenAlex's `group_by` and `sort` parameters for them, and
 * the shape of the groups that come back.
 * @module services/openalex/group-by
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

import { normalizeProviderValue } from './provider-text.js';
import type { AnalyzeParams, GroupRecord, Measure, MeasureStat, MeasureValue } from './types.js';

/**
 * True/false group_by fields whose names carry no `is_`/`has_` segment. OpenAlex names every
 * other boolean field that way, on every entity type.
 */
const UNPREFIXED_BOOLEAN_GROUP_BY_FIELDS: ReadonlySet<string> = new Set([
  'mag_only',
  'open_access.any_repository_has_fulltext',
]);

/**
 * Fields whose buckets OpenAlex counts one search each instead of aggregating: every continent
 * field, and works `version` and `best_open_version`. It answers them with every bucket on one
 * count-descending page and `next_cursor: null`, ignoring `per_page`, `sort`, and any `cursor`
 * with HTTP 200. Exact names, not a rule on the leaf: `primary_location.version` and the other
 * location versions are plain fields that page by cursor.
 */
const FIXED_BUCKET_GROUP_BY_FIELDS: ReadonlySet<string> = new Set([
  'authorships.institutions.continent',
  'best_open_version',
  'continent',
  'institution_awarded.continent',
  'institutions.continent',
  'last_known_institutions.continent',
  'recipient_countries.continent',
  'version',
]);

/** The native suffix that adds a field's missing-value bucket to a group_by. */
const UNKNOWN_BUCKET_SUFFIX = ':include_unknown';

/** A group_by field without its suffix: `:include_unknown`, or OpenAlex's deprecated `:known`. */
export function groupByFieldName(field: string): string {
  const suffixAt = field.indexOf(':');
  return suffixAt === -1 ? field : field.slice(0, suffixAt);
}

/**
 * Whether one group_by field is true/false, ignoring its suffix: such a field has a true and a
 * false group, and on some fields (`mag_only`, `best_oa_location.is_oa`) `:include_unknown` adds
 * an unknown one, all on one page whatever `per_page` says. OpenAlex answers its `cursor=*` with
 * HTTP 400 ("Cannot use cursor pagination when grouping fields that return true or false.").
 *
 * A field is boolean when any dotted segment starts with `is_` or `has_` — the segment, not the
 * leaf, so `has_content.pdf` counts — or when it is one of the unprefixed fields above. That
 * covered every groupable boolean on every entity type in a live sweep (2026-10-28), and no
 * groupable field it matches is anything but true/false.
 */
export function isBooleanGroupBy(field: string): boolean {
  const name = groupByFieldName(field);
  return (
    UNPREFIXED_BOOLEAN_GROUP_BY_FIELDS.has(name) ||
    name.split('.').some((segment) => segment.startsWith('is_') || segment.startsWith('has_'))
  );
}

/** Whether one group_by field is in `FIXED_BUCKET_GROUP_BY_FIELDS`, ignoring its suffix. */
function isFixedBucketGroupBy(field: string): boolean {
  return FIXED_BUCKET_GROUP_BY_FIELDS.has(groupByFieldName(field));
}

/** One field of a group_by, and whether its missing-value bucket is requested. */
export interface GroupByField {
  field: string;
  includeUnknown: boolean;
}

/**
 * Whether one page holds every group of a group_by, however few `per_page` asks for, so nothing
 * was omitted from it: a single true/false or fixed-bucket field. Never several fields — OpenAlex
 * refuses both kinds in a multi-field group_by.
 */
export function returnsEveryGroup(fields: readonly GroupByField[]): boolean {
  return (
    fields.length === 1 &&
    fields.every(({ field }) => isBooleanGroupBy(field) || isFixedBucketGroupBy(field))
  );
}

/**
 * Split a group_by into its fields, outermost first. OpenAlex nests up to three comma-separated
 * fields — each group carries the next field's groups — and refuses a fourth with HTTP 400, so a
 * longer list passes through to that refusal. `:include_unknown` is per field upstream:
 * `includeUnknown` requests the bucket on every field, and a native suffix enables only the field
 * it is written on, in any letter case as OpenAlex reads it. Each segment is trimmed: OpenAlex
 * refuses `publication_year, type` (" type is not a valid field").
 */
export function parseGroupBy(groupBy: string, includeUnknown: boolean): GroupByField[] {
  return groupBy.split(',').map((untrimmed) => {
    const segment = untrimmed.trim();
    const field = segment.toLowerCase().endsWith(UNKNOWN_BUCKET_SUFFIX)
      ? segment.slice(0, -UNKNOWN_BUCKET_SUFFIX.length)
      : segment;
    return { field, includeUnknown: includeUnknown || field !== segment };
  });
}

/** The group_by OpenAlex is sent: each field once, suffixed where its bucket is requested. */
export function groupByParam(fields: readonly GroupByField[]): string {
  return fields
    .map(({ field, includeUnknown }) =>
      includeUnknown ? `${field}${UNKNOWN_BUCKET_SUFFIX}` : field,
    )
    .join(',');
}

/**
 * How an aggregation is ordered and continued:
 * - `count`: neither `sort` nor `cursor` — count-descending at every level, one page.
 * - `key_walk`: `cursor` — key-ascending, continued by `next_cursor`; `*` opens the walk.
 * - `key_sort`: `sort=key:asc` and no `cursor` — key-ascending at every level of a multi-field
 *   group_by, one page.
 * - `rank`: `sort` set to `<field>.<stat>:desc` and no `cursor` — the statistic descending at
 *   every level, one page; OpenAlex returns it beside `count` on every group, keyed `metricName`,
 *   except on a group_by it does not rank by (see `carriesStatistic`).
 */
export type GroupOrder =
  | { kind: 'count' }
  | { kind: 'key_walk'; cursor: string }
  | { kind: 'key_sort' }
  | { kind: 'rank'; metricName: string; sort: string; stat: MeasureStat };

/** OpenAlex's key for a statistic: `<stat>_<field>`, dots as underscores (`sum_cited_by_count`). */
export function measureName({ field, stat }: Measure): string {
  return `${stat}_${field.replaceAll('.', '_')}`;
}

/**
 * The one ordering decision for an aggregation: the service sends it and
 * `openalex_analyze_trends` reports it in its echo and notices, so the two cannot disagree.
 *
 * A ranking decides alone: the tool rejects it beside `order` or a cursor, and OpenAlex serves a
 * ranked aggregation without a continuation. Its value comes back keyed `<stat>_<field>`, dots as
 * underscores (`sum_cited_by_count`, `max_summary_stats_h_index`). Otherwise a caller's cursor
 * continues a key walk whatever `order` says, except on a single fixed-bucket field, which keeps
 * count order: OpenAlex would ignore the cursor there, so a `count` order beside one means it was
 * not sent. OpenAlex refuses a cursor on a true/false field and on a multi-field group_by
 * ("Cursor pagination is not supported with multi-dimensional group_by."), and those refusals
 * pass through. Order "key" opens a walk at `cursor=*` on one field, except a true/false or
 * fixed-bucket field, which keeps count order. Several fields sort by key instead, which OpenAlex
 * applies at every level and serves without a continuation.
 */
export function resolveGroupOrder(
  fields: readonly GroupByField[],
  { order, cursor, rankBy }: Pick<AnalyzeParams, 'order' | 'cursor' | 'rankBy'>,
): GroupOrder {
  if (rankBy) {
    return {
      kind: 'rank',
      metricName: measureName(rankBy),
      sort: `${rankBy.field}.${rankBy.stat}:desc`,
      stat: rankBy.stat,
    };
  }
  const fixedBuckets = fields.length === 1 && fields.every((f) => isFixedBucketGroupBy(f.field));
  if (cursor && !fixedBuckets) return { kind: 'key_walk', cursor };
  if (order !== 'key' || returnsEveryGroup(fields)) return { kind: 'count' };
  return fields.length > 1 ? { kind: 'key_sort' } : { kind: 'key_walk', cursor: '*' };
}

/** The path segment ending an ID field's missing-value key, in any case. */
const UNKNOWN_KEY_SEGMENT = '/unknown';

/**
 * Keys OpenAlex gives the missing-value bucket `:include_unknown` adds: `-111`/`-111.0` on
 * numeric fields in count order; `unknown` on text fields, under key-ascending traversal, and on
 * entity-ID fields; and an OpenAlex URL ending in that segment on the other ID fields — lower
 * case (`/languages/unknown`, `/domains/unknown`) except on every country-code field, which keys
 * it `/countries/UNKNOWN` (live sweep of every groupable field on all nine entity types,
 * 2026-12-05). Only the segment matches in any case: the bare key stays exact, since a text
 * field can hold a real value spelled `Unknown`.
 */
function isUnknownGroupKey(key: string): boolean {
  return (
    key === '-111' ||
    key === '-111.0' ||
    key === 'unknown' ||
    key.slice(-UNKNOWN_KEY_SEGMENT.length).toLowerCase() === UNKNOWN_KEY_SEGMENT
  );
}

/**
 * Whether any group, at any level, carries the key `name`. OpenAlex accepts a ranking sort on a
 * few group_by fields it does not rank by — every continent field, and works `version` and
 * `best_open_version`, none of which a multi-field group_by takes — and serves their plain
 * count-order groups with the statistic on none of them (live, 2026-12-05).
 */
export function carriesStatistic(groups: readonly GroupRecord[], name: string): boolean {
  return groups.some(
    (group) =>
      Object.hasOwn(group, name) ||
      (group.groups !== undefined && carriesStatistic(group.groups, name)),
  );
}

/**
 * The statistic a ranked aggregation returned for one group, read from the key the request named.
 * Once any group carries it (`carriesStatistic`), OpenAlex sends it beside `count` on every group
 * at every level — the unknown bucket and a group with `groups: []` included — and, except under
 * `sum`, which gives 0, null for a group none of whose entities has a value (live, 2026-12-05).
 * A group without a number or null there is a body this server cannot read, not a group without
 * a statistic.
 */
function groupMetric(group: GroupRecord, name: string): MeasureValue {
  const value: unknown = Reflect.get(group, name);
  if (typeof value === 'number' || value === null) return { name, value };
  throw serviceUnavailable(
    `OpenAlex returned no ${name} value for the group ${group.key} of a ranked aggregation, which carries it on every group.`,
    { reason: 'upstream_unavailable' },
  );
}

/**
 * Normalize one aggregation group and every level nested under it. `key` stays byte-identical to
 * upstream — it is what a caller matches and filters on — while the label is provider text. A
 * level flags its unknown bucket only when its own field requested one (`fields[depth]`), since
 * no other level can carry one. A multi-field group_by nests the next field's groups under every
 * group but the deepest, which OpenAlex returns with no `groups` key; a group whose entities all
 * lack the next field carries `groups: []`. A ranked aggregation's statistic, named by
 * `metricName`, is lifted into `metric` at every level; every other key upstream adds is dropped.
 */
export function normalizeGroup(
  group: GroupRecord,
  fields: readonly GroupByField[],
  depth: number,
  metricName: string | undefined,
): GroupRecord {
  return {
    key: group.key,
    key_display_name: normalizeProviderValue(group.key_display_name),
    count: group.count,
    ...(fields[depth]?.includeUnknown && isUnknownGroupKey(group.key)
      ? { is_unknown: true as const }
      : {}),
    ...(metricName === undefined ? {} : { metric: groupMetric(group, metricName) }),
    ...(group.groups
      ? {
          groups: group.groups.map((child) => normalizeGroup(child, fields, depth + 1, metricName)),
        }
      : {}),
  };
}
