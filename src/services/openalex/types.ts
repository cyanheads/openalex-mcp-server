/**
 * @fileoverview Domain types for OpenAlex API interactions.
 * @module services/openalex/types
 */

/**
 * The entity types OpenAlex autocompletes by name: `/autocomplete/<type>` serves each, and
 * cross-entity `/autocomplete` returns matches of these types only.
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
  sample?: number | undefined;
  searchMode?: 'keyword' | 'exact' | 'semantic' | undefined;
  seed?: string | undefined;
  select?: string[] | undefined;
  sort?: string | undefined;
}

export interface SearchResult {
  /** Set on an `id` lookup that read the `id` as an arXiv ID: how it reached the work. */
  arxiv?: ArxivResolution;
  meta: {
    count: number;
    per_page: number;
    next_cursor: string | null;
    /** Present only on a list response OpenAlex reported a merged-away ID on (gh #155). */
    merged_ids?: MergedId[];
  };
  results: EntityRecord[];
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
   * Rank groups by a statistic of a number field, descending, at every level. Never set beside
   * `order` or `cursor`: `openalex_analyze_trends` rejects both pairs before any request.
   */
  rankBy?: RankBy | undefined;
}

export interface AnalyzeResult {
  groups: GroupRecord[];
  meta: {
    count: number;
    groups_count: number | null;
    next_cursor: string | null;
    /** Present only when OpenAlex reported a merged-away ID the filters named (gh #155). */
    merged_ids?: MergedId[];
  };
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

export interface AutocompleteResult {
  results: AutocompleteRecord[];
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

/** The statistics OpenAlex ranks aggregation groups by (`sort=<field>.<stat>:desc`). */
export const RANK_STATS = ['sum', 'mean', 'min', 'max'] as const;

export type RankStat = (typeof RANK_STATS)[number];

/** A ranking of aggregation groups: `stat` of the number field `field` over each group. */
export interface RankBy {
  field: string;
  stat: RankStat;
}

/** The statistic a ranked aggregation computes for one group. */
export interface GroupMetric {
  /** OpenAlex's key for the value: `<stat>_<field>`, dots as underscores (`sum_cited_by_count`). */
  name: string;
  /**
   * Under `mean`, `min`, and `max`, null when none of the group's entities has a value for the
   * field, and on every group for a field OpenAlex does not aggregate; a `sum` is 0 there, never
   * null.
   */
  value: number | null;
}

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
  /**
   * Set on every group, at every level, of an aggregation ranked by `rankBy` — unless OpenAlex
   * returned the statistic on no group, for a group_by it does not rank by.
   */
  metric?: GroupMetric;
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
  hint: string | null;
  id: string;
  works_count: number | null;
}
