/**
 * @fileoverview Domain types for OpenAlex API interactions.
 * @module services/openalex/types
 */

/**
 * The entity types OpenAlex autocompletes by name: `/autocomplete/<type>` serves each. Cross-entity
 * `/autocomplete` also returns countries, licenses, SDGs, work types, and languages, which are
 * values of a works filter (see `AutocompleteRecord.filter_key`).
 */
export const AUTOCOMPLETE_ENTITY_TYPES = [
  'works',
  'authors',
  'sources',
  'institutions',
  'topics',
  'keywords',
  'publishers',
  'funders',
] as const;

export type AutocompleteEntityType = (typeof AUTOCOMPLETE_ENTITY_TYPES)[number];

/**
 * Every entity type the server reads. `awards` (grants, keyed by `G…` IDs) has list, filter,
 * group_by, and by-ID endpoints but no autocomplete — `/autocomplete/awards` 404s — so it sits
 * outside `AUTOCOMPLETE_ENTITY_TYPES`.
 */
export const ENTITY_TYPES = [...AUTOCOMPLETE_ENTITY_TYPES, 'awards'] as const;

export type EntityType = (typeof ENTITY_TYPES)[number];

/** The start of every OpenAlex ID written as a URL, ahead of the bare `W…`, `A…`, … ID. */
export const OPENALEX_ID_PREFIX = 'https://openalex.org/';

/** A work's OpenAlex ID as OpenAlex sends it, with the bare `W…` ID captured. */
export const OPENALEX_WORK_URL = /^https:\/\/openalex\.org\/(W\d+)$/;

export function isEntityType(value: string): value is EntityType {
  return (ENTITY_TYPES as readonly string[]).includes(value);
}

/** Is an unvalidated upstream value a JSON object? */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Default `select` fields applied to searches and single-entity lookups alike when the caller
 * doesn't specify `select`. Prevents 20-70KB-per-record responses from blowing up context windows.
 *
 * `best_oa_location` earns its place on works despite the payload it adds (~36% on a 25-record
 * page): it is the field naming the readable copy — `pdf_url`, `license`, `version`, and the
 * hosting source — and on a green-OA work that copy sits in a repository, not at the closed
 * publisher page `primary_location` points to. Without it, finding a paper and reading it takes
 * two calls.
 *
 * `is_retracted`, `is_pulled`, and `pull_notice_works` are the only sign that a work is retracted,
 * withdrawn, or removed; each covers works the other two miss, and together they add 62 bytes of
 * JSON and 76 of rendered text to a record with no notice. `status` on institutions marks an
 * inactive or withdrawn ROR record that otherwise reads as current. Topics leave `keywords` out:
 * dozens of objects a topic, three quarters of a default topics page, and a drill-down one
 * `select` away.
 */
export const DEFAULT_SELECT: Record<EntityType, string[]> = {
  works: [
    'id',
    'doi',
    'display_name',
    'publication_year',
    'type',
    'cited_by_count',
    'is_retracted',
    'is_pulled',
    'pull_notice_works',
    'open_access',
    'primary_topic',
    'primary_location',
    'best_oa_location',
  ],
  authors: [
    'id',
    'display_name',
    'orcid',
    'works_count',
    'cited_by_count',
    'last_known_institutions',
    'summary_stats',
    'topics',
  ],
  institutions: [
    'id',
    'display_name',
    'ror',
    'country_code',
    'type',
    'status',
    'works_count',
    'cited_by_count',
  ],
  sources: [
    'id',
    'display_name',
    'issn_l',
    'type',
    'is_oa',
    'works_count',
    'cited_by_count',
    'host_organization_name',
  ],
  topics: [
    'id',
    'display_name',
    'description',
    'subfield',
    'field',
    'domain',
    'works_count',
    'cited_by_count',
  ],
  keywords: ['id', 'display_name', 'works_count', 'cited_by_count'],
  publishers: ['id', 'display_name', 'works_count', 'cited_by_count', 'country_codes'],
  funders: ['id', 'display_name', 'works_count', 'cited_by_count', 'country_code'],
  /**
   * Awards carry no `cited_by_count` or `works_count`. `description` (several KB) and
   * `funded_outputs` (at most 100 work IDs, however many the award funded) stay out; the full
   * output set is works filtered by `awards.id`.
   */
  awards: [
    'id',
    'display_name',
    'funder',
    'funder_award_id',
    'amount_usd',
    'start_date',
    'end_date',
    'lead_investigator',
    'institution_awarded',
    'funded_outputs_count',
  ],
};

/**
 * OpenAlex's works corpora: the curated `core` (the default), the `expansion` layer of mostly
 * dataset and repository records (`is_xpac`), or `all` of both.
 */
export const CORPUS_VALUES = ['core', 'expansion', 'all'] as const;

export type Corpus = (typeof CORPUS_VALUES)[number];

/**
 * OpenAlex's switches over its default works view, which leaves out the expansion corpus, pulled
 * works (retracted, withdrawn, or removed), and components of other works. Each is sent only when
 * set — `false` included, since `include_pulled=false` keeps pulled works out even under a filter
 * that would bring them back — and only on a works list request: a by-ID fetch answers under any
 * view, and the other entity types reject all three.
 */
export interface WorksView {
  corpus?: Corpus | undefined;
  includeParts?: boolean | undefined;
  includePulled?: boolean | undefined;
}

export interface SearchParams extends WorksView {
  cursor?: string | undefined;
  /**
   * Milliseconds the whole call may take from when `search()` starts — every request it sends,
   * every retry and backoff included — after which it fails as `upstream_timeout`. A tool that
   * chains several calls under one deadline passes each what the earlier ones left.
   */
  deadlineMs?: number | undefined;
  entityType: EntityType;
  filters?: Record<string, string> | undefined;
  id?: string | undefined;
  /**
   * 1-based page number, for semantic search and samples only. OpenAlex pages both with
   * `page`/`per_page` and continues neither by `cursor`, so the two are never sent together.
   */
  page?: number | undefined;
  perPage?: number | undefined;
  query?: string | undefined;
  /**
   * Ask OpenAlex to reorder the top 100 of a relevance-sorted works search by how well each work
   * answers it, and select the `rerank_score` it gives each. A page it reranks costs twice what the
   * search does, so only a caller's own request sets this.
   */
  rerank?: boolean | undefined;
  sample?: number | undefined;
  searchMode?: 'keyword' | 'exact' | 'semantic' | undefined;
  seed?: string | undefined;
  select?: string[] | undefined;
  sort?: string | undefined;
  /**
   * The only works a works list may hold, as bare `W…` IDs, at least one: a condition of its own
   * beside `filters`, so a caller's `openalex` filter narrows them. Any number is one list to page,
   * sort, and count. Naming works brings back pulled ones and components, as an ID filter does.
   */
  workIds?: readonly string[] | undefined;
}

/** What a request's filters gave up to fit the length OpenAlex accepts. */
export interface FilterFit {
  /**
   * The filter keys, as the caller wrote them, whose bare RORs went out bare on a field that matches
   * a ROR only as its URL, so they matched nothing. Absent when no key's did.
   */
  unmatchedRorKeys?: string[];
}

export interface SearchResult extends FilterFit {
  /** Set on an `id` lookup that read the `id` as an arXiv ID: how it reached the work. */
  arxiv?: ArxivResolution;
  meta: {
    count: number;
    per_page: number;
    next_cursor: string | null;
    /** Present only on a list response OpenAlex reported a merged-away ID on (gh #155). */
    merged_ids?: MergedId[];
    /** Why OpenAlex did not rerank the page, in its own words (`past_window`). */
    rerank_reason?: string;
    /**
     * Whether this page's order came from OpenAlex's reranker. Present only when OpenAlex said so:
     * under `rerank`, and on a page whose `cursor` continues a reranked walk.
     */
    reranked?: boolean;
    /**
     * Present only when OpenAlex stopped a request this result is built from after 5 seconds and
     * answered with what it had found by then: `count`, `results`, or both are partial.
     */
    timed_out?: true;
  };
  results: EntityRecord[];
  /**
   * The one of a sample's two requests that OpenAlex stopped, when the other finished: the `draw`
   * that fills `results`, or the population `count`. Absent when both were stopped or neither was.
   */
  stoppedSampleRequest?: 'draw' | 'count';
}

/**
 * A merged-away ID a list request's filters named, and the ID OpenAlex merged it into and
 * answered with in its place, both as OpenAlex URLs (gh #155). OpenAlex follows a chain of
 * merges to its end, so `merge_into_id` is the surviving record.
 */
export interface MergedId {
  id: string;
  merge_into_id: string;
}

/**
 * How a works lookup by arXiv ID reached its work (gh #137). OpenAlex has no arXiv-ID path, so the
 * ID is looked up by the DOI arXiv registers for it, and by its arXiv landing page when no work
 * carries that DOI.
 */
export interface ArxivResolution {
  /** The versionless arXiv ID the caller's identifier was read as. */
  arxivId: string;
  /** The version the caller's identifier named (`v5`), dropped: OpenAlex keeps one work per paper. */
  droppedVersion?: string;
  /**
   * `doi`: found by `10.48550/arXiv.<id>`, an unbilled by-ID fetch. `landing_page`: that DOI
   * found nothing, and a list request on the arXiv landing page — billed — found the work.
   */
  via: 'doi' | 'landing_page';
}

export interface AnalyzeParams extends WorksView {
  cursor?: string | undefined;
  entityType: EntityType;
  filters?: Record<string, string> | undefined;
  /**
   * One field, or up to three comma-separated fields that OpenAlex nests outermost first. A
   * native `:include_unknown` suffix on a field requests that field's missing-value bucket.
   */
  groupBy: string;
  /** Request the missing-value bucket on every field of `groupBy`. */
  includeUnknown?: boolean | undefined;
  /**
   * Statistics to compute over every group and over the whole filtered set. OpenAlex computes none
   * beside a missing-value bucket: `openalex_analyze_trends` rejects that pair before any request,
   * as it does the bucket beside `minCount` or a median or percent `rankBy`.
   */
  measures?: readonly Measure[] | undefined;
  /** Leave out every group with fewer entities, at every level. */
  minCount?: number | undefined;
  /**
   * Sort order for groups. Omit (or `"count"`) for count-descending — the top-N groups by
   * count, matching OpenAlex's native default. Pass `"key"` to enumerate all distinct values
   * of one field in key-ascending order with cursor pagination, or to sort every level of a
   * multi-field group_by by key on one page. Boolean fields, continent fields, and works
   * `version` and `best_open_version` keep count order and have no cursor pagination: a cursor
   * on a boolean field is refused upstream, and one on the others is not sent. On any other
   * field a supplied cursor selects key order. OpenAlex can wrap to earlier groups; stop on a
   * repeated first key or a short/empty page.
   */
  order?: 'count' | 'key' | undefined;
  perPage?: number | undefined;
  /**
   * Rank groups by a statistic, descending, at every level. Never set beside `order` or `cursor`:
   * `openalex_analyze_trends` rejects both pairs before any request.
   */
  rankBy?: Measure | undefined;
}

/** What one page of groups leaves out. */
export interface GroupCoverage {
  /** Nested lists that held more than `perPage` groups and were cut to that many. */
  cutLists: number;
  /** `omittedGroups` rests on OpenAlex's own total, which can be off by a group in several hundred. */
  estimated: boolean;
  /** Top-level groups left out; null when some were and OpenAlex gave no usable total. */
  omittedGroups: number | null;
  /** OpenAlex sent only part of a several-field answer, so a nested list of any length can be cut. */
  partialNesting: boolean;
}

export interface AnalyzeResult extends FilterFit {
  /** Set only on groups that came through the query object, and not on a key walk. */
  coverage?: GroupCoverage;
  groups: GroupRecord[];
  meta: {
    count: number;
    groups_count: number | null;
    next_cursor: string | null;
    /** Present only when OpenAlex reported a merged-away ID the filters named (gh #155). */
    merged_ids?: MergedId[];
    /**
     * Present only when OpenAlex stopped the aggregation after 5 seconds and answered with what it
     * had counted by then: `count` and `groups` are partial.
     */
    timed_out?: true;
  };
  /**
   * The statistics asked for, over the whole filtered set. Set only on groups that came through the
   * query object, when `measures` or `rankBy` asked for one.
   */
  summary?: MeasureValues;
}

/**
 * A name search. Filter fields belong to one entity type, so `filters` comes only with
 * `entityType`: a search across every type takes none.
 */
export type AutocompleteParams =
  | { entityType?: undefined; filters?: undefined; query: string }
  | {
      entityType: AutocompleteEntityType;
      filters?: Record<string, string> | undefined;
      query: string;
    };

export interface AutocompleteResult extends FilterFit {
  /**
   * Why the check for pulled works among a name search's `results` failed, so that none of them is
   * marked. Absent when it answered, or had no work to check.
   */
  pulledCheckFailedReason?: string;
  results: AutocompleteRecord[];
  /**
   * Set on a search with no entity type for a name so short that OpenAlex takes it to only some of
   * the types (`isShortName`): how many source matches the lookup beside it found to list at the
   * end of `results`, and why that lookup failed when it did.
   */
  shortName?: { failedReason?: string; sourceMatches: number };
}

export interface EntityRecord {
  /**
   * Null on records OpenAlex chose not to title — paratext works and other untitled entries,
   * roughly 0.5% of works. A page containing one is data, not a failure, so the type and the
   * tool output schemas both admit null rather than rejecting the whole page.
   */
  display_name: string | null;
  id: string;
  [key: string]: unknown;
}

/**
 * The statistics OpenAlex computes over a group. `percent` takes a true/false field and the others a
 * number field; `min` and `max` also take a date, except in a ranking alone.
 */
export const MEASURE_STATS = ['mean', 'median', 'sum', 'min', 'max', 'percent'] as const;

export type MeasureStat = (typeof MEASURE_STATS)[number];

/** A statistic to compute over each group: `stat` of the field `field`. */
export interface Measure {
  field: string;
  stat: MeasureStat;
}

/**
 * A statistic as OpenAlex computes it: a string for the `min` or `max` of a date. Null when none of
 * the entities has a value for the field; a `sum` is 0 there, never null. A ranking alone gives the
 * same null or 0 on every group of a field OpenAlex does not aggregate that way.
 */
export type StatisticValue = number | string | null;

/** One statistic over a group's entities. */
export interface MeasureValue {
  /** `<stat>_<field>`, the field as the caller named it, dots as underscores (`sum_cited_by_count`). */
  name: string;
  value: StatisticValue;
}

/** Statistics keyed by `MeasureValue.name`, over a group's entities or the whole filtered set. */
export type MeasureValues = Record<string, StatisticValue>;

export interface GroupRecord {
  count: number;
  /**
   * The next field's groups within this one, on every level of a multi-field group_by but the
   * deepest; empty when none of this group's entities has a value for that field. Absent on a
   * single-field group_by.
   */
  groups?: GroupRecord[];
  /**
   * Set only on the missing-value bucket `include_unknown` adds, whose key is an OpenAlex
   * sentinel (`-111`, `unknown`, `…/unknown`, `…/UNKNOWN`) rather than a measured value.
   */
  is_unknown?: true;
  key: string;
  /** Null when OpenAlex has no display label; the group key remains available. */
  key_display_name: string | null;
  /** The statistics `measures` asked for, in its order: on every group, at every level. */
  measures?: MeasureValues;
  /**
   * Set on every group, at every level, of an aggregation ranked by `rankBy` — unless OpenAlex
   * returned the statistic on no group, for a group_by it does not rank by.
   */
  metric?: MeasureValue;
}

export interface AutocompleteRecord {
  cited_by_count: number;
  /**
   * Never null from the autocomplete endpoint, which matches on this field. Null is reachable
   * only through the identifier path, which fetches the entity record directly and so inherits
   * `EntityRecord`'s untitled case.
   */
  display_name: string | null;
  entity_type: string;
  external_id: string | null;
  /**
   * The works filter `id` is a value of. Set only on a country, license, SDG, work type, or
   * language, which cross-entity autocomplete alone returns and no by-ID lookup here opens.
   */
  filter_key?: string;
  hint: string | null;
  id: string;
  /** Set on a work OpenAlex marks pulled: retracted, withdrawn, or removed. */
  is_pulled?: true;
  works_count: number | null;
}
