/**
 * @fileoverview One-hop citation graph traversal: citations / references / reviews / related_to from
 * a seed work, with the seed's own retraction and pull status, and on request the references of its
 * printed list that OpenAlex matched to no work.
 * @module mcp-server/tools/definitions/citation-graph.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { discloseFilterRepairs, filtersInput } from '@/mcp-server/tools/filters-input.js';
import { idMerge, mergedIdsOutputSchema } from '@/mcp-server/tools/merged-ids.js';
import { optionalEnum, unwrapOptionalEnum } from '@/mcp-server/tools/optional-enum.js';
import { clampPageSize, pageSizeSchema } from '@/mcp-server/tools/page-size.js';
import { partialResultNotice, timedOutOutputSchema } from '@/mcp-server/tools/partial-result.js';
import {
  buildRecordPage,
  formatRecordPage,
  LIST_FORMAT,
  windowsOutputSchema,
} from '@/mcp-server/tools/record-page.js';
import { renderBudgetTrailer } from '@/mcp-server/tools/render-budget.js';
import { droppedWildcardNotice } from '@/mcp-server/tools/search-texts.js';
import {
  describeSelect,
  recordSelectStringConversion,
  selectInput,
} from '@/mcp-server/tools/select-input.js';
import {
  noneMatchedNotice,
  noPrintedListNotice,
  pageUnmatched,
  referenceCapNotice,
  unmatchedReferencesOutputSchema,
} from '@/mcp-server/tools/unmatched-references.js';
import {
  type WorksViewInput,
  worksView,
  worksViewParts,
} from '@/mcp-server/tools/works-view-input.js';
import { arxivResolutionNotice } from '@/services/openalex/arxiv-id.js';
import { PUBLIC_COUNTRY_GROUPS, quoteCallerText } from '@/services/openalex/filter-values.js';
import { countdown } from '@/services/openalex/openalex-client.js';
import {
  buildSearchFilter,
  getOpenAlexService,
  translateFilterKey,
} from '@/services/openalex/openalex-service.js';
import {
  CORPUS_VALUES,
  type EntityRecord,
  OPENALEX_ID_PREFIX,
  type SearchParams,
  type SearchResult,
} from '@/services/openalex/types.js';

/**
 * How long the seed lookup — up to three requests for an arXiv ID — and the graph page may take
 * together. One request's own worst case, three 10 s attempts and their backoff, is ~34 s, so two
 * in a row could outlast the 60 s an MCP client waits; one deadline across both settles the call
 * by 50 s, the graph page getting what the seed lookup left. (gh #137)
 */
const CALL_DEADLINE_MS = 50_000;
/** What `meta.count` counts, in the rendered header. */
const EDGE_NOUN = 'edge(s)';

/** The OpenAlex filters a walk runs as. `direction` sets one, so `filters` may not name any. */
const GRAPH_FILTERS = ['cites', 'cited_by', 'related_to'] as const;
type GraphFilter = (typeof GRAPH_FILTERS)[number];

/**
 * `citations` and `references` say what they return. `cites` and `cited_by`, OpenAlex's own names
 * for the same two walks, read the other way round in plain English (gh #24) and stay as synonyms.
 */
const DIRECTIONS = ['citations', 'references', 'reviews', ...GRAPH_FILTERS] as const;
type Direction = (typeof DIRECTIONS)[number];

/** What a direction walks: one of the filters, or the seed's review links, which no filter reaches. */
type Walk = GraphFilter | 'reviews';

const DIRECTION_WALK: Record<Direction, Walk> = {
  citations: 'cites',
  references: 'cited_by',
  reviews: 'reviews',
  cites: 'cites',
  cited_by: 'cited_by',
  related_to: 'related_to',
};

const RESERVED_FILTER_KEYS: ReadonlySet<string> = new Set<string>(GRAPH_FILTERS);

/**
 * What the seed lookup selects, still one unbilled by-ID request: `id` confirms the seed, the
 * counts are its own tallies of the works citing it, the works it cites, and the works reviewing
 * it, and the status fields say whether OpenAlex marks it retracted, withdrawn, or removed.
 */
const SEED_SELECT = [
  'id',
  'cited_by_count',
  'referenced_works_count',
  'reviewed_by_count',
  'is_retracted',
  'is_pulled',
  'pull_notice_works',
];

/**
 * The seed ID OpenAlex answered with the work it was merged into, which the graph is then walked
 * from — the lookup says nothing of the merge, so the IDs are compared (gh #155).
 */
function mergedSeedNotice(seedId: string, seed: EntityRecord): string | undefined {
  const merge = idMerge(seedId, seed.id);
  return merge
    ? `The seed ${merge.from} was merged into ${merge.into}; the edges below are walked from ${merge.into}.`
    : undefined;
}

/**
 * The seed's retraction or pull status and the notice works OpenAlex links to it. The flags are
 * the status: a notice link on a work neither flag marks is no sign of either, and a record
 * without them says nothing, so both stay silent. A notice is authored Markdown, so the OpenAlex
 * text it repeats is escaped.
 */
function seedStatusNotice(workId: string, seed: EntityRecord): string | undefined {
  const status =
    seed.is_retracted === true
      ? 'retracted'
      : seed.is_pulled === true
        ? 'withdrawn or removed'
        : undefined;
  if (status === undefined) return;
  const notices = (Array.isArray(seed.pull_notice_works) ? seed.pull_notice_works : []).flatMap(
    (entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || !('id' in entry)) return [];
      if (typeof entry.id !== 'string') return [];
      const id = escapeMarkdown(entry.id.replace(OPENALEX_ID_PREFIX, ''));
      return 'link_type' in entry && typeof entry.link_type === 'string'
        ? [`${id} (${escapeMarkdown(entry.link_type)})`]
        : [id];
    },
  );
  const named =
    notices.length === 0
      ? ''
      : ` ${notices.length === 1 ? 'Notice' : 'Notices'}: ${notices.join(', ')}.`;
  return `OpenAlex marks the seed work ${escapeMarkdown(workId)} as ${status}.${named}`;
}

/** The seed's own tally for each walk that has one. */
const SEED_TALLY: Partial<Record<Walk, { field: string; noun: string }>> = {
  cites: { field: 'cited_by_count', noun: 'citing works' },
  cited_by: { field: 'referenced_works_count', noun: 'references' },
  reviews: { field: 'reviewed_by_count', noun: 'reviews' },
};

/**
 * Each works view input at the value that widens the default view, and what it brings back. A
 * `reviews` walk lists works by ID, which brings back pulled works and components unasked, so there
 * those two leave works out only when `false`.
 */
const WIDENINGS: readonly {
  label: string;
  narrowsReviews: (view: WorksViewInput) => boolean;
  widened: (view: WorksViewInput) => boolean;
}[] = [
  {
    label: '`corpus: "all"` (expansion-corpus works)',
    narrowsReviews: (view) => view.corpus !== 'all',
    widened: (view) => view.corpus === 'all',
  },
  {
    label: '`include_pulled: true` (retracted, withdrawn, or removed works)',
    narrowsReviews: (view) => view.include_pulled === false,
    widened: (view) => view.include_pulled === true,
  },
  {
    label: '`include_parts: true` (components of other works)',
    narrowsReviews: (view) => view.include_parts === false,
    widened: (view) => view.include_parts === true,
  },
];

/** The works view inputs that could still bring works back to a walk, as one list, or ''. */
function openWidenings(walk: Walk, view: WorksViewInput): string {
  return LIST_FORMAT.format(
    WIDENINGS.filter(({ narrowsReviews, widened }) =>
      walk === 'reviews' ? narrowsReviews(view) : !widened(view),
    ).map(({ label }) => label),
  );
}

const hasFilters = (filters: Record<string, string> | undefined): boolean =>
  Object.keys(filters ?? {}).length > 0;

/**
 * A first, unfiltered page matching fewer edges than the seed's own tally for that walk: both
 * numbers, and the works view inputs the call has not widened. Filters or a later
 * page make the two counts incomparable, and `related_to` has no tally. The tally is OpenAlex's
 * own count, which even the widest view can exceed (1,798 works cite W2741809807 under
 * `corpus=all` against a `cited_by_count` of 1,794), so the notice never promises to close it.
 */
function countGapNotice(
  workId: string,
  seed: EntityRecord,
  input: WorksViewInput & {
    direction: Direction;
    filters?: Record<string, string> | undefined;
    cursor?: string | undefined;
  },
  matched: number,
): string | undefined {
  const walk = DIRECTION_WALK[input.direction];
  const tally = SEED_TALLY[walk];
  if (!tally || input.cursor !== undefined || hasFilters(input.filters)) return;
  const recorded = seed[tally.field];
  if (typeof recorded !== 'number' || recorded <= matched) return;
  const open = openWidenings(walk, input);
  const widen =
    open === ''
      ? 'Every works view input is already widened.'
      : `Not yet widened here, each bringing back works ${walk === 'reviews' ? 'this' : 'the default'} view leaves out: ${open}.`;
  return `The seed work ${escapeMarkdown(workId)} records ${recorded.toLocaleString('en-US')} ${tally.noun} (\`${tally.field}\`), more than the ${matched.toLocaleString('en-US')} this walk matches. ${widen} The seed's count is OpenAlex's own tally, which no view is guaranteed to match.`;
}

/**
 * The request as one line: caller text is JSON-encoded, so a line break in it stays escaped.
 * Raw, as the `echo` field carries it; a notice repeating it escapes it for Markdown. A
 * `citations` or `references` direction names the filter it ran as.
 */
function buildCitationEcho(
  input: WorksViewInput & {
    seed_id: string;
    direction: Direction;
    filters?: Record<string, string> | undefined;
    sort?: string | undefined;
  },
): string {
  const walk = DIRECTION_WALK[input.direction];
  const direction = walk === input.direction ? walk : `${input.direction} (${walk})`;
  const parts = [`seed_id=${JSON.stringify(input.seed_id)}`, `direction=${direction}`];
  if (hasFilters(input.filters)) parts.push(`filters=${JSON.stringify(input.filters)}`);
  parts.push(...worksViewParts(input).map((part) => part.rendered));
  if (input.sort) parts.push(`sort=${JSON.stringify(input.sort)}`);
  return parts.join(' | ');
}

/** One page of a walk. */
interface WalkedPage {
  /** How many reviews OpenAlex links to the seed, whatever the page holds of them. `reviews` only. */
  linkedReviews?: number;
  result: SearchResult;
}

/**
 * One page of the works that review the seed. OpenAlex's links name them, and the works list then
 * holds them alone; with none linked there is no list to ask for.
 */
async function walkReviews(
  workId: string,
  page: SearchParams & { perPage: number },
  ctx: Context,
  timeLeft: () => number,
): Promise<WalkedPage> {
  const service = getOpenAlexService();
  const { timedOut, workIds } = await service.reviews(workId, ctx, { deadlineMs: timeLeft() });
  const { meta, ...rest }: SearchResult =
    workIds.length === 0
      ? { meta: { count: 0, per_page: page.perPage, next_cursor: null }, results: [] }
      : await service.search({ ...page, workIds, deadlineMs: timeLeft() }, ctx);
  return {
    linkedReviews: workIds.length,
    result: { ...rest, meta: { ...meta, ...(timedOut && { timed_out: true as const }) } },
  };
}

/**
 * Why a page holds no edges, and what to do about it. On a `cursor` continuation (`*` opens a walk)
 * the walk already returned every edge it had, so advice to verify the seed would send the caller
 * after a seed that is fine; so would that advice on a seed whose links OpenAlex answered. A notice
 * is authored Markdown, so the caller text `echo` repeats is escaped in it.
 */
function emptyPageNotice(
  workId: string,
  echo: string,
  input: WorksViewInput & {
    cursor?: string | undefined;
    filters?: Record<string, string> | undefined;
  },
  linkedReviews: number | undefined,
): string {
  const seed = `the seed work ${escapeMarkdown(workId)}`;
  if (linkedReviews === 0) {
    return `OpenAlex links no reviews to ${seed}. It has linked only part of the reviews it holds, so this does not show that the work was never reviewed.`;
  }
  if (input.cursor !== undefined && input.cursor !== '*') {
    return `Pagination exhausted for ${escapeMarkdown(echo)} — the previous page held the last edge, so this one came back empty. Stop paging rather than broadening filters or changing direction.`;
  }
  if (linkedReviews === undefined) {
    return `No edges for ${escapeMarkdown(echo)}. Verify the seed_id with openalex_resolve_name, broaden filters, or try a different direction.`;
  }
  const linked = `OpenAlex links ${linkedReviews.toLocaleString('en-US')} review${linkedReviews === 1 ? '' : 's'} to ${seed}, but none matches this request: ${escapeMarkdown(echo)}.`;
  const open = openWidenings('reviews', input);
  const remedies = [
    hasFilters(input.filters) ? 'broaden `filters`' : undefined,
    open === '' ? undefined : `widen the works view with ${open}`,
  ].filter((remedy) => remedy !== undefined);
  return remedies.length === 0 ? linked : `${linked} To see them, ${remedies.join(' or ')}.`;
}

export const getCitationGraphTool = tool('openalex_get_citation_graph', {
  description:
    "Walk the citation graph one hop from a seed work. `direction` picks the edge: `citations`, the works that cite the seed; `references`, the works the seed cites; `reviews`, the peer reviews and book reviews of the seed; or `related_to`, OpenAlex's algorithmically-related works. `cites` is a synonym of `citations` and `cited_by` of `references` — OpenAlex's own filter names, which invert the common English reading. Results use the works schema; combine with filters/sort to narrow further. A page holds `per_page` works and `next_cursor` continues it. `include_unmatched` adds the references of the seed that OpenAlex matched to no work. Edges come from OpenAlex's default works view, which leaves out the expansion corpus, pulled works, and components of other works; `corpus`, `include_pulled`, and `include_parts` widen it. A `reviews` walk leaves out the expansion corpus alone.",
  sourceUrl:
    'https://github.com/cyanheads/openalex-mcp-server/blob/main/src/mcp-server/tools/definitions/citation-graph.tool.ts',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    {
      reason: 'unmatched_quote_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value sent unquoted has an unmatched double quote.',
      recovery: 'Pair double quotes used for a search phrase, or remove the stray quote.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'OpenAlex throttled the request for exceeding its per-second ceiling (HTTP 429).',
      retryable: true,
      recovery:
        'Wait several seconds and retry; consider lowering request frequency for this caller.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_budget_exhausted',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The OpenAlex daily usage budget is spent (HTTP 429).',
      retryable: false,
      recovery:
        "This server's daily OpenAlex budget is spent, so retrying now will not succeed. It refills once a day at a fixed time, and the error's retryAfter is the seconds until then.",
      thrownBy: 'service',
    },
    {
      reason: 'upstream_plan_required',
      code: JsonRpcErrorCode.Forbidden,
      when: 'A filter or sort is one OpenAlex serves only on a paid plan — a filter on created_date, updated_date, or a from_/to_ form of either, or a sort by created_date or updated_date (HTTP 403 "Plan upgrade required").',
      retryable: false,
      recovery:
        'Drop every filter on created_date, updated_date, or a from_/to_ form of either, and any sort by created_date or updated_date, then rerun; retrying unchanged will not succeed. publication_date needs no paid plan: filter on publication_date, from_publication_date, or to_publication_date to bound a date range, and sort by publication_date to order by date.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'OpenAlex did not respond within the request deadline.',
      retryable: true,
      recovery:
        'Retry after a short delay; if timeouts persist, narrow the request with tighter filters to reduce upstream load.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'OpenAlex was unreachable or unusable — HTTP 503, a connection failure, a body that was empty, HTML, or unparseable JSON, or a redirect that loops or points to a non-http(s) location.',
      retryable: true,
      recovery:
        'Wait and retry; check https://openalex.org for service status if the outage persists. A failed redirect is not retryable: reach the entity by another of its identifiers or a search.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'OpenAlex rejected the API key (HTTP 401).',
      recovery:
        'Check that OPENALEX_API_KEY is set to a valid OpenAlex account API key (free from https://openalex.org/settings/api).',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'OpenAlex denied access to the requested resource (HTTP 403).',
      recovery:
        'Confirm the API key has access to this entity type or endpoint, then retry the request.',
      thrownBy: 'service',
    },
    {
      reason: 'comma_in_filter_value',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A filter value contains a comma, which collides with the OpenAlex filter separator, on a field that takes no phrase. Free-text search filters (any `.search` key, such as title.search or abstract.search.exact) and fields matched as whole text (display_name, awards.funder_display_name, awards.funder_award_id, authorships.institutions.geo.city, authorships.institutions.geo.region, raw_affiliation_strings, biblio fields, raw_type fields such as locations.raw_type) are exempt: a comma there is sent quoted, as part of the phrase.',
      recovery:
        'Use `|` for OR within a filter value (e.g. "2020|2021"), or move a phrase that contains commas into a free-text search filter such as title.search or raw_affiliation_strings.search.exact.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_range_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A numeric filter (publication_year, cited_by_count, fwci, and the other count, year, and score fields) holds a range OpenAlex cannot read: a negative bound, a reversed range (high bound first), a "!" before a comparison or an open range on most numeric fields, a bound that is not a plain decimal, or two comparisons ANDed in one value. Checked before the seed lookup.',
      recovery:
        'Write the bound as a non-negative decimal number: >=N, <=N, >N, <N, a..b, a.., or ..b, low bound first. "!" negates an exact value or a closed range a..b on every numeric field.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_country_code',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A country filter (a key ending in country_code, country_codes, or countries) holds a segment that is neither a country code nor a collection ID, such as a misspelled name, an unassigned number, "unknown", or two codes joined by a space ("DE US").',
      recovery: `Pass the country as an ISO 3166-1 alpha-2 code such as DE, US, or GB (an alpha-3 code, numeric code, or English name is converted), or null for works with no country. A group of countries goes in as its collection ID: ${PUBLIC_COUNTRY_GROUPS}.`,
      thrownBy: 'service',
    },
    {
      reason: 'mixed_and_or_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value puts "|" (OR) beside an AND operator — a "+", or a space on a field where words mean AND (on a country field a space is always part of a country name, and inside a language name it is part of the name). OpenAlex splits the value on "|" first and drops every alternative that ANDs more than one value, so no single value can carry both.',
      recovery:
        'Keep "|" and the AND operator in separate filter keys: OR the alternatives in this key and put the AND in a second key that reaches the same values — {"authorships.institutions.country_code": "DE|FR", "institutions.country_code": "US"} matches works with (DE or FR) and US. The filters object holds each key once, so where no second key fits, run one call per alternative instead.',
      thrownBy: 'service',
    },
    {
      reason: 'quote_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value sent to OpenAlex double-quoted holds a double quote that would end it early. On a field matched as whole text, a value the server quotes can hold its own double quotes in pairs with no comma between them, but not in a "|" list. Any other value the server quotes for its comma, or that the caller wrapped in double quotes on any filter but a free-text search, can hold none.',
      recovery:
        'Remove the double quote from the value; a phrase is matched without quoting its own text. A stored value that holds double quotes itself is searched alone, not in a "|" list.',
      thrownBy: 'service',
    },
    {
      reason: 'doi_prefix_list_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value on doi_starts_with joins prefixes with "|". OpenAlex compares each alternative of that list with the whole DOI, so none of the prefixes would match.',
      recovery:
        'Run one call per prefix. For a list of whole DOIs use the doi filter, which takes "|".',
      thrownBy: 'service',
    },
    {
      reason: 'too_many_wikidata_ids',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value on wikidata or ids.wikidata lists more than 25 Wikidata IDs, and not every one is a URL in a spelling OpenAlex stores. Funders and publishers store that URL in four spellings, so each ID takes four of the 100 "|" values OpenAlex reads.',
      recovery: 'Split the list into calls of at most 25 IDs.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex rejected an invalid filter, select, or sort field name (HTTP 400).',
      recovery:
        'The upstream message names the rejected token and suggests close matches. Pass a valid OpenAlex work ID (W…), DOI, PMID, PMCID, or arXiv ID for seed_id, and browse the valid work fields with openalex_describe_fields("works", "filter") for filters or openalex_describe_fields("works", "select") for select.',
      thrownBy: 'service',
    },
    {
      reason: 'collection_not_found',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A filter value names a collection ("col_…") that OpenAlex does not hold, or that is private to another account (HTTP 404). The seed work was found.',
      recovery: `Copy the collection ID exactly, since its case counts; a private collection reads as missing unless this server's OpenAlex API key owns it. OpenAlex's public country groups: ${PUBLIC_COUNTRY_GROUPS}.`,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_id_value',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'An entity-ID filter received a value that is not an OpenAlex ID — usually a name (HTTP 400).',
      recovery:
        'Call openalex_resolve_name to turn the name into an OpenAlex ID, then filter by that ID. Entity filters such as authorships.author.id and primary_topic.id accept IDs only.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_sort_requires_search',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'sort=-relevance_score was used but the citation-graph query has no active search (HTTP 400).',
      recovery:
        'Sorting by relevance_score requires an active search, which a citation-graph walk lacks — choose a concrete sort field such as -cited_by_count or -publication_date, or add a `*.search` filter.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_params_other',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex rejected the request (HTTP 400) for a reason other than an invalid field name.',
      recovery:
        'Read the upstream message in the error above and adjust the request — check filter operators, value formats, and cursor/per_page bounds.',
      thrownBy: 'service',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused a request over the 8,190 bytes it reads (HTTP 400), whichever filter carries the length. Bytes are counted after percent-encoding: a quote, a parenthesis, or a "|" takes three, and a letter outside ASCII six or more.',
      recovery:
        'Split the longest "|" list in `filters`, which holds at most 100 values, across several calls and merge their results, or shorten its text. A "!" list cannot be split this way, since each call would return what another excludes.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_wildcard_requires_exact',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused a * or ? wildcard in a stemmed works .search filter that has a .search.exact form (HTTP 400).',
      recovery:
        'Use the `.search.exact` key the message names in place of the `.search` filter (title.search → title.search.exact), or remove a `*` that is part of the text rather than a wildcard.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_wildcard_prefix_too_short',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused a * wildcard with fewer than three characters before it in a .search filter value (HTTP 400).',
      recovery:
        'Put at least three characters before the `*` in the filter value (micro*), or remove a `*` that is part of a name, such as A* alone or in quotes.',
      thrownBy: 'service',
    },
    {
      reason: 'reserved_filter_key',
      code: JsonRpcErrorCode.ValidationError,
      when: 'filters contains cites/cited_by/related_to, or an alias of one such as cited_works — the direction parameter reserves those keys.',
      recovery:
        'Remove the reserved key from filters, or restate the relationship through direction.',
    },
    {
      reason: 'unmatched_without_references',
      code: JsonRpcErrorCode.ValidationError,
      when: "`include_unmatched` is true with a direction other than `references` or `cited_by`. The unmatched references are lines of the seed work's own reference list, which no other direction walks.",
      recovery:
        'Set direction: "references" to list what seed_id cites and could not be matched, or leave include_unmatched off.',
    },
    {
      reason: 'id_type_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'seed_id is a native OpenAlex ID of another entity type — an author, source, institution, topic, publisher, funder, award, or concept ID rather than a work ID.',
      recovery:
        "seed_id must identify a work — pass the work's OpenAlex ID (W…), DOI, PMID, PMCID, or arXiv ID. To walk the works of an author or other entity, list them first with openalex_search_entities filters.",
      thrownBy: 'service',
    },
    {
      reason: 'id_dot_segment',
      code: JsonRpcErrorCode.ValidationError,
      when: 'seed_id holds a `.` or `..` path segment, written plainly or percent-encoded.',
      recovery:
        "Pass the work's identifier itself — its OpenAlex ID (W…), DOI, PMID, PMCID, or arXiv ID — with no relative path segments.",
      thrownBy: 'service',
    },
    {
      reason: 'entity_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'OpenAlex has no work matching the seed_id — for an arXiv ID, no work carries its 10.48550/arXiv DOI and the lookup by its arXiv landing page found none, found several (`data.candidates`), or failed upstream (`data.fallbackFailedReason`).',
      recovery:
        'Verify seed_id with openalex_resolve_name, or pass a known OpenAlex work ID (W…), DOI, PMID, PMCID, or arXiv ID. For an arXiv paper OpenAlex finds under neither its DOI nor its landing page, find the work by title with openalex_search_entities.',
    },
    {
      reason: 'response_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: "The response's structuredContent or content[] text would exceed 8,000,000 bytes — a wide `select` on a large page. A page is never shortened to fit.",
      recovery:
        'Rerun with the per_page the error names when it names one, or narrow `select` to the fields you need; if one work alone is too large, fetch it by `id` with openalex_search_entities and page its largest array with `slice`.',
    },
  ],
  inputAliases: { filter: 'filters', limit: 'per_page', work_id: 'seed_id' },
  input: z.object({
    seed_id: z
      .string()
      .min(1)
      .describe(
        'Seed work identifier. Accepts OpenAlex work ID ("W2741809807", or its OpenAlex record-page or API URL such as "https://openalex.org/works/W2741809807"), DOI ("10.1038/nature12373" or full URL), PMID ("12345678" or "https://pubmed.ncbi.nlm.nih.gov/12345678"), PMCID ("PMC1234567" or a PubMed Central URL such as "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/"), or arXiv ID ("1706.03762", "arXiv:hep-th/9901001", an arxiv.org URL, or its 10.48550/arXiv DOI; a version suffix is dropped and named in `notice`). Use openalex_resolve_name first if you only have a title.',
      ),
    direction: z
      .enum(DIRECTIONS)
      .describe(
        '"citations": works that cite seed_id (incoming citations). "references": works that seed_id cites (its reference list). "reviews": works that review seed_id, the peer reviews and book reviews OpenAlex links to it, for one list request more than the other directions cost; most works have none. "related_to": OpenAlex algorithmically-related works (~8-30 typical, may be empty for less-cited seeds). "cites" is a synonym of "citations" and "cited_by" of "references": OpenAlex\'s filter names, which invert the common English reading.',
      ),
    filters: filtersInput({ nativeString: false })
      .optional()
      .describe(
        'Additional filter record object to narrow the graph, using the same value syntax as openalex_search_entities; native string input is unavailable here. Example: publication_year=">2020", is_oa="true". On numeric fields, `>=N`, `<=N`, `a..b`, `a..`, and `..b` are inclusive ranges, sent as OpenAlex\'s hyphen ranges (`N-`, `-N`, `a-b`); a negative bound, a reversed range, or, on most numeric fields, a `!` before a comparison or an open range is rejected. Boolean values, non-negative numbers, nested objects (`{"authorships":{"author":{"id":"A1"}}}` reads as `authorships.author.id`), and a key wrapped in quotes are read as string values under dotted keys and disclosed in `notice`, except that a non-negative whole number at the top level is sent as its decimal text without a notice. null, arrays, empty objects, negative or exponent numbers, and two keys naming one field are rejected. Country fields take ISO 3166-1 alpha-2 codes ("DE") and `language` takes ISO 639-1 codes ("en"); alpha-3, numeric, ISO 639-2, and English-name forms are converted — a multi-word name is one value, so "South Korea|Japan" ORs two countries — and a value that is neither a country code nor a collection ID is rejected. A collection ID matches any country in the collection, alone, negated, or in a "|" list ("col_LV29j8URoX" is the EU27, "col_WrLDEu2hj4" the OECD; the error for an unknown country lists the rest). A multi-word value on a field matched as whole text (display_name, awards.funder_display_name, authorships.institutions.geo.city, raw_affiliation_strings, locations.raw_type) matches as one phrase ("National Science Foundation"; a comma, as in "University of California, Berkeley", is part of it, and double quotes of its own must be paired), "!" and "|" included, but cannot be ANDed with "+" in the same field. A value sent unquoted must have paired double quotes; balanced search phrases remain valid. Filters are checked before the seed lookup. A value mixing "|" with an AND operator — a "+", or a space on a field where words mean AND — is rejected, since OpenAlex drops every "|" alternative that ANDs more than one value; put the AND in a second key instead. Do not include cites/cited_by/related_to, nor an alias of one such as cited_works — those keys are set by the `direction` parameter.',
      ),
    corpus: optionalEnum(CORPUS_VALUES).describe(
      'Which works corpus the graph page draws from. Omitted, OpenAlex\'s default view applies: the curated core, leaving out the expansion corpus (a one-time layer of mostly dataset and single-repository records, `is_xpac`), pulled works, and components of other works — so a walk can match fewer edges than the seed\'s own `cited_by_count`, `referenced_works_count`, or `reviewed_by_count`. "core" is that default; "expansion" walks only expansion works; "all" walks core and expansion together. No value brings back pulled works — `include_pulled` does — and `include_parts` brings back components. A `reviews` walk holds pulled works and components already, so there only the expansion corpus is left out. The seed lookup answers under any view. A `cursor` does not carry it: send the same value on every page, since a page fetched without it comes from the default view.',
    ),
    include_pulled: z
      .boolean()
      .optional()
      .describe(
        "true brings back pulled works — retracted, withdrawn, or removed — which OpenAlex's default view leaves out of the graph page under every `corpus`; false keeps them out even where a filter would bring them back (`is_retracted`, `is_pulled`, `pull_notice_works`, or an ID filter such as `openalex` or `doi`) or where the direction is `reviews`, which holds them unless this is false. Omitted, the default view applies. A `cursor` does not carry it: send the same value on every page.",
      ),
    include_parts: z
      .boolean()
      .optional()
      .describe(
        "true brings back components of other works — a figure or data file with its own DOI, a book's front matter, single records of a data series — which OpenAlex's default view leaves out of the graph page; false keeps them out even where a filter would bring them back (`has_parent_work`, `parent_works`, `lineage`, or an ID filter such as `openalex` or `doi`) or where the direction is `reviews`, which holds them unless this is false. Omitted, the default view applies. A `cursor` does not carry it: send the same value on every page.",
      ),
    sort: z
      .string()
      .optional()
      .describe(
        'Sort field. Prefix with "-" for descending. Comma-separate for a multi-key sort, applied left to right, with the "-" prefix set per key ("-publication_year,cited_by_count" sorts by year descending, then citations ascending). Common: "cited_by_count", "-publication_date". Omitted, OpenAlex orders the works by citation percentile (`cited_by_percentile_year.max`), then `cited_by_count`, both descending; with a `*.search` filter, by relevance to it. Pass "-cited_by_count" for a strict most-cited order.',
      ),
    select: selectInput
      .optional()
      .describe(
        'OpenAlex work field names to return. Always returned: id, display_name. Defaults to the curated works select if omitted. Only top-level fields project. A nested name returns the top-level object holding it, with a notice: `is_oa`, `oa_status`, `oa_url`, `any_repository_has_fulltext` → `open_access`, and any dotted name whose first segment is a top-level field (`primary_location.source.display_name` → `primary_location`, `authorships.author` → `authorships` — `author_list` is the compact form). A name holding commas is split on them (`["doi,title"]`), and a comma-separated string is accepted too (`"doi,title"`, when OPENALEX_SELECT_STRING_INPUT is on), both disclosed in `notice`. `author_list` returns each author in authorship order as `{id, display_name, orcid}` (`orcid` null when absent), a compact alternative to `authorships`, which also carries institutions and affiliations; neither the default nor `["*"]` includes it. A wide projection on a large page makes a large response, so name the fields you need.',
      ),
    per_page: pageSizeSchema(100)
      .default(25)
      .describe(
        'Results per page. Default 25; a value over 100 returns 100 and says so (rejected instead on a server set to OPENALEX_CLAMP_PER_PAGE=false). With `include_unmatched` it also sizes the page of `unmatched_references`.',
      ),
    include_unmatched: z
      .boolean()
      .default(false)
      .describe(
        "true adds `unmatched_references`: the lines of seed_id's reference list that OpenAlex matched to no work, which no walk returns. Only with direction `references` or `cited_by`; any other is rejected. The list is free, but OpenAlex sends it whole on every call, up to a few megabytes for the longest, so leave this off on calls that only page `results`. `cursor`, `filters`, `sort`, `select`, and the works view inputs do not affect it.",
      ),
    unmatched_offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        '0-based index of the first unmatched reference to return, with `include_unmatched: true`: pass back `unmatched_references.next_offset`. It pages that list alone, and `cursor` pages `results` alone, so either can move without the other.',
      ),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Pagination cursor from a previous response. Pass to get the next page. Omit it on the first call. A cursor does not carry `corpus`, `include_pulled`, or `include_parts`: send the values the first page used with every cursor.',
      ),
  }),
  output: z.object({
    meta: z
      .object({
        count: z
          .number()
          .describe('Total edges from seed_id in this direction (across all pages).'),
        per_page: z
          .number()
          .describe(
            'Page size OpenAlex echoed for this request — the applied per_page after clamping, not the number of records returned. A short or exhausted page carries fewer records than this.',
          ),
        next_cursor: z
          .string()
          .nullable()
          .describe(
            'Cursor for the next page; pass it back unchanged as `cursor`. null when no further page exists, except on a final page that exactly fills `per_page`: OpenAlex still returns a cursor there, and it leads to an empty page. On a page marked `timed_out`, null is not the end of the edges.',
          ),
        timed_out: timedOutOutputSchema,
        merged_ids: mergedIdsOutputSchema,
      })
      .describe('Result metadata including pagination.'),
    results: z
      .array(
        z
          .object({
            id: z.string().describe('OpenAlex work ID.'),
            display_name: z
              .string()
              .nullable()
              .describe(
                'Work title. null when OpenAlex holds no title for the record (paratext works and other untitled entries) — use `id` to identify it.',
              ),
          })
          .loose()
          .describe(
            'A single OpenAlex work record on the citation graph. Additional fields vary by `select`.',
          ),
      )
      .describe(
        'Works on the citation graph in this direction. Text values are plain text — HTML entities decoded, HTML/JATS/MathML markup removed — except identifier and URL fields such as `id`, `doi`, `ids`, and `*_url`, returned exactly as OpenAlex stores them; an abstract arrives reconstructed as `abstract` (null when OpenAlex has none), and a selected `author_list` as one `{id, display_name, orcid}` entry per author. Possibly capped author arrays are in `windows`.',
      ),
    windows: windowsOutputSchema,
    unmatched_references: unmatchedReferencesOutputSchema,
  }),

  // Agent-facing context for the success path — the query as parsed (seed + direction),
  // the total edge count, and recovery guidance for empty traversals. Populated via
  // ctx.enrich(...) so it reaches structuredContent and content[] alike.
  enrichment: {
    echo: z
      .string()
      .describe(
        'Compact echo of seed_id, direction, filters, corpus, include_pulled, include_parts, sort — surfaces what was actually queried when no edges are returned. A `citations` or `references` direction is followed by the filter it ran as: `direction=references (cited_by)`.',
      ),
    totalCount: z.number().describe('Total edges from seed_id in this direction across all pages.'),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance notice. Set when per_page was clamped (requested and applied sizes), the filters record was normalized (booleans, numbers, nested objects, or quoted keys; it names the keys), OpenAlex dropped a wildcard from a longer stemmed works search in the filters (it names the word and the exact search that expands it), a `select` name was widened to its top-level parent or a comma-joined name was split, an arXiv ID seed's version was dropped or the seed was found by its billed landing-page lookup, when the seed's OpenAlex ID was merged into another work, which the edges are walked from (naming both IDs; merged IDs the filters name are in `meta.merged_ids` instead), when the seed work is retracted, or withdrawn or removed, as OpenAlex marks it (naming the notice works OpenAlex links to it; the status describes the seed, not its edges), when a first page of a citations, references, or reviews walk with no filters matches fewer edges than the seed's own `cited_by_count`, `referenced_works_count`, or `reviewed_by_count` (both numbers, and the works view inputs not yet widened, which may still not close the gap), when a references walk cannot reach every reference because OpenAlex keeps at most 5,000 for one work (with `include_unmatched`, also how many works the whole list links), when OpenAlex holds no printed reference list to look for unmatched references in, when `unmatched_offset` was sent without `include_unmatched`, when no edges are returned — a first call suggests verifying the seed_id, broadening filters, or trying a different direction; a reviews walk says instead that OpenAlex links no reviews to the seed, or how many it links that this request left out; a cursor continuation says the walk is already past its last edge — when OpenAlex stopped the walk early (`meta.timed_out`), in place of the count comparison and the no-edges advice (what is partial, and how to let it finish), and when a work carries exactly 100 authorships or author_list entries (possibly capped). Absent otherwise.",
      ),
    budget: z
      .object({
        costUsd: z
          .number()
          .describe(
            'USD this call spent, covering every upstream request — the seed lookup (up to three for an arXiv ID, one of them a billed landing-page lookup), the graph page itself, and for `reviews` the lookup of the links that name them, billed like one list request. On a seed with over 100 reviews, `filters` are applied in a list request of their own for every 100, billed as a search when a `.search` filter is among them. The seed lookup is unbilled unless seed_id carries characters past the identifier itself (`W2741809807#x` still resolves to W2741809807), which OpenAlex bills like one list request, or is an arXiv ID found by its landing page.',
          ),
        remainingUsd: z.number().describe("USD left in today's OpenAlex budget after this call."),
        resetsInSeconds: z
          .number()
          .describe('Seconds until the daily budget refills, once a day at a fixed time.'),
        prepaidRemainingUsd: z
          .number()
          .optional()
          .describe(
            'USD left in the prepaid balance — a separate pool OpenAlex draws on only after the daily allowance runs out, and which the daily reset does not refill. Add it to `remainingUsd` for the full spendable amount. Absent when the account holds no prepaid balance.',
          ),
      })
      .optional()
      .describe(
        'What this call cost against the OpenAlex daily budget and what is left of it. Price a full walk before committing to it: `totalCount` ÷ `per_page` × `costUsd` against `remainingUsd`. Absent when OpenAlex omitted the accounting headers.',
      ),
  },

  enrichmentTrailer: {
    echo: { label: 'Query' },
    totalCount: { label: 'Total Edges' },
    budget: { render: renderBudgetTrailer },
  },

  async handler(parsedInput, ctx) {
    const { filters: normalized, ...rest } = parsedInput;
    const corpus = unwrapOptionalEnum(rest.corpus, 'openalex_get_citation_graph', 'corpus', ctx);
    const input = {
      ...rest,
      corpus,
      filters: normalized?.value,
      // A blank or whitespace-only sort names no key and is never sent, so it is no sort.
      sort: rest.sort?.trim() ? rest.sort : undefined,
    };
    const filterRepairs = discloseFilterRepairs(normalized, 'openalex_get_citation_graph', ctx);
    /**
     * Reject a `filters` key that `direction` owns — merging it would silently overwrite one.
     * The check runs on the *translated* key, not the raw one: `cited_works` is an alias of
     * `cites`, so reading the caller's spelling alone let it past the guard and the collision
     * happened a layer down, where the direction won and the caller's filter disappeared.
     */
    const reserved = Object.keys(input.filters ?? {}).find((key) =>
      RESERVED_FILTER_KEYS.has(translateFilterKey('works', key)),
    );
    if (reserved !== undefined) {
      const upstreamKey = translateFilterKey('works', reserved);
      const resolution = upstreamKey === reserved ? '' : ` — it resolves to \`${upstreamKey}\``;
      throw ctx.fail(
        'reserved_filter_key',
        `${reserved} cannot be passed in filters${resolution}, and direction reserves cites/cited_by/related_to.`,
        { reservedKey: reserved, direction: input.direction },
      );
    }

    const walk = DIRECTION_WALK[input.direction];
    if (input.include_unmatched && walk !== 'cited_by') {
      throw ctx.fail(
        'unmatched_without_references',
        `include_unmatched lists the references of seed_id that OpenAlex could not match, and direction "${input.direction}" does not walk its references.`,
        { direction: input.direction },
      );
    }

    // A filter value the graph search would refuse fails here, before the seed lookup's request.
    if (input.filters) buildSearchFilter('works', input.filters);

    if (input.select?.converted) recordSelectStringConversion('openalex_get_citation_graph', ctx);
    const service = getOpenAlexService();

    /**
     * Resolve any accepted seed identifier to a bare W-ID and confirm it exists. The graph
     * filters (`cites`/`cited_by`/`related_to`) themselves don't validate the seed — passing a
     * non-existent W-ID returns zero edges, indistinguishable from a valid seed with no citations
     * yet. A singleton `/works/{id}` lookup gates the query so bad seeds surface as NotFound
     * (a 404 bubbles from the service as `entity_not_found` too) and good seeds with empty graphs
     * return honest empty results. The same request reads the seed's own status (`SEED_SELECT`).
     */
    const timeLeft = countdown(CALL_DEADLINE_MS);
    const seedLookup = await service.search(
      { entityType: 'works', id: input.seed_id, select: SEED_SELECT, deadlineMs: CALL_DEADLINE_MS },
      ctx,
    );
    const seedRecord = seedLookup.results[0];
    if (!seedRecord?.id) {
      throw ctx.fail(
        'entity_not_found',
        `Could not resolve seed_id ${quoteCallerText(input.seed_id)} to an OpenAlex work ID.`,
        { seedId: input.seed_id },
      );
    }
    const workId = seedRecord.id.replace(OPENALEX_ID_PREFIX, '');
    const pageSize = clampPageSize(input.per_page, 100, 'openalex_get_citation_graph', ctx);

    const page = {
      entityType: 'works' as const,
      filters: input.filters,
      ...worksView(input),
      sort: input.sort,
      select: input.select?.value,
      perPage: pageSize.applied,
      cursor: input.cursor,
    };
    const walkPage = async (): Promise<WalkedPage> => {
      if (walk === 'reviews') return walkReviews(workId, page, ctx, timeLeft);
      const filters = { ...input.filters, [walk]: workId };
      return { result: await service.search({ ...page, filters, deadlineMs: timeLeft() }, ctx) };
    };

    // A walk that fails has failed the call, so the list still on its way is ended with it.
    const walkFailed = new AbortController();
    const [walked, list] = await Promise.allSettled([
      walkPage().catch((error: unknown) => {
        walkFailed.abort();
        throw error;
      }),
      input.include_unmatched
        ? service.referenceList(workId, ctx, {
            deadlineMs: timeLeft(),
            signal: walkFailed.signal,
          })
        : undefined,
    ]);
    if (walked.status === 'rejected') throw walked.reason;
    if (list.status === 'rejected') throw list.reason;
    const { linkedReviews, result } = walked.value;
    const referenceList = list.value;

    ctx.log.info('Citation graph fetched', {
      seedId: input.seed_id,
      direction: input.direction,
      resultCount: result.results.length,
      totalCount: result.meta.count,
    });

    const echo = buildCitationEcho(input);
    ctx.enrich({ echo, totalCount: result.meta.count });
    // A page OpenAlex stopped early shows neither an empty graph, nor the end of the walk, nor a gap
    // to the seed's own tally, so one notice takes the place of all three.
    const partialNotice =
      result.meta.timed_out &&
      partialResultNotice({ entityType: 'works', holds: 'records', filters: input.filters });
    const empty = result.results.length === 0;
    // An empty page of reviews has a notice of its own that gives the number OpenAlex links.
    const comparesToTally = !partialNotice && !(empty && walk === 'reviews');

    const selected = describeSelect('works', input.select?.value);

    const outcome = buildRecordPage({
      entityType: 'works',
      meta: {
        count: result.meta.count,
        per_page: result.meta.per_page,
        next_cursor: result.meta.next_cursor,
        ...(result.meta.timed_out && { timed_out: result.meta.timed_out }),
        ...(result.meta.merged_ids && { merged_ids: result.meta.merged_ids }),
      },
      noun: EDGE_NOUN,
      echo,
      totalCount: result.meta.count,
      totalLabel: 'Total Edges',
      // The seed notices — how it was resolved, then what OpenAlex marks it — precede the page's.
      notices: [
        pageSize.notice,
        filterRepairs,
        droppedWildcardNotice({ entityType: 'works', filters: input.filters }),
        input.unmatched_offset > 0 && !input.include_unmatched
          ? `\`unmatched_offset\` ${input.unmatched_offset} was not used: it pages the unmatched references, which \`include_unmatched: true\` with \`direction: "references"\` returns.`
          : undefined,
        seedLookup.arxiv && arxivResolutionNotice(seedLookup.arxiv),
        mergedSeedNotice(input.seed_id, seedRecord),
        seedStatusNotice(workId, seedRecord),
        comparesToTally ? countGapNotice(workId, seedRecord, input, result.meta.count) : undefined,
        walk === 'cited_by'
          ? referenceCapNotice(workId, seedRecord.referenced_works_count, referenceList)
          : undefined,
        ...selected.notices,
        partialNotice ??
          (empty
            ? ((referenceList && noneMatchedNotice(workId, referenceList)) ??
              emptyPageNotice(workId, echo, input, linkedReviews))
            : undefined),
        referenceList && noPrintedListNotice(workId, referenceList),
        // The partial notice speaks of "the count and the records", which this list is not among.
        partialNotice && referenceList
          ? '`unmatched_references` came from a request of its own and is complete.'
          : undefined,
      ],
      unmatchedReferences:
        referenceList && pageUnmatched(referenceList, input.unmatched_offset, pageSize.applied),
      records: result.results,
      path: 'list',
      continuation: 'cursor',
      widenedFields: selected.widenedFields,
    });
    if (outcome.kind === 'too_large') {
      throw ctx.fail('response_too_large', outcome.message, outcome.data);
    }

    if (outcome.notice) ctx.enrich.notice(outcome.notice);
    return outcome.page;
  },

  format: (result) => formatRecordPage(result, EDGE_NOUN),
});
