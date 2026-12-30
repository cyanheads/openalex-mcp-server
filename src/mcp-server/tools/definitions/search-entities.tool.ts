/**
 * @fileoverview Primary discovery and lookup tool for OpenAlex entities.
 * @module mcp-server/tools/definitions/search-entities.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { discloseFilterRepairs, filtersInput } from '@/mcp-server/tools/filters-input.js';
import { blankableObject } from '@/mcp-server/tools/input-handling.js';
import { idMerge, mergedIdNotice, mergedIdsOutputSchema } from '@/mcp-server/tools/merged-ids.js';
import { optionalEnum, unwrapOptionalEnum } from '@/mcp-server/tools/optional-enum.js';
import { clampCount, countSchema, pageSizeSchema } from '@/mcp-server/tools/page-size.js';
import { partialResultNotice, timedOutOutputSchema } from '@/mcp-server/tools/partial-result.js';
import { readSearchText } from '@/mcp-server/tools/query-input.js';
import {
  buildRecordPage,
  buildSlicePage,
  formatRecordPage,
  type PageOutcome,
  windowsOutputSchema,
} from '@/mcp-server/tools/record-page.js';
import { renderBudgetTrailer } from '@/mcp-server/tools/render-budget.js';
import {
  rerankedOutputSchema,
  rerankNotice,
  rerankReasonOutputSchema,
} from '@/mcp-server/tools/rerank.js';
import { droppedWildcardNotice } from '@/mcp-server/tools/search-texts.js';
import {
  describeSelect,
  recordSelectStringConversion,
  selectInput,
} from '@/mcp-server/tools/select-input.js';
import {
  type WorksViewInput,
  worksOnlyFailure,
  worksView,
  worksViewParts,
} from '@/mcp-server/tools/works-view-input.js';
import { arxivResolutionNotice } from '@/services/openalex/arxiv-id.js';
import {
  isFreeTextSearchKey,
  PUBLIC_COUNTRY_GROUPS,
  quoteCallerText,
  storedWikidataListNotice,
  unmatchedRorNotice,
} from '@/services/openalex/filter-values.js';
import {
  getOpenAlexService,
  normalizeSort,
  selectRecordKey,
} from '@/services/openalex/openalex-service.js';
import { CORPUS_VALUES, ENTITY_TYPES } from '@/services/openalex/types.js';

const PER_PAGE_CAP = 100;
const PER_PAGE_DEFAULT = 25;
const SEMANTIC_PER_PAGE_CAP = 50;
/** The most authorships OpenAlex stores per work, the longest array a slice needs to cover. */
const SLICE_LIMIT_CAP = 5000;
const SLICE_LIMIT_DEFAULT = 50;
/**
 * The largest sample OpenAlex draws, and the most records of one it serves by page number:
 * `page × per_page` above it is refused upstream even inside a smaller draw.
 */
const SAMPLE_MAX = 10_000;
const SAMPLE_MAX_LABEL = SAMPLE_MAX.toLocaleString('en-US');
/** What `meta.count` counts, in the rendered header. */
const RESULT_NOUN = 'result(s)';

const filterStringConversions = createCounter(
  'openalex.filter_string.conversions',
  'Native filter strings converted to records',
  '{conversion}',
);

type SearchEchoInput = WorksViewInput & {
  entity_type: string;
  id?: string | undefined;
  query?: string | undefined;
  search_mode?: string | undefined;
  filters?: Record<string, string> | undefined;
  sort?: string | undefined;
  rerank?: boolean | undefined;
  sample?: number | undefined;
  seed?: string | undefined;
};

/**
 * The parameters that shape a *list* query, each paired with its echo rendering. Ground truth
 * is `OpenAlexService.search()`: its `id` branch requests `/{entity_type}/{id}` with `select`
 * alone, so every parameter named here is dropped on that path — by OpenAlex itself, which
 * answers an entity-by-ID URL identically whether or not search params ride along.
 *
 * Pagination (`per_page`, `cursor`, `page`) is deliberately absent: a singleton lookup is one
 * record by definition, so page size and position have nothing to apply to. Naming them would be
 * noise, not a warning.
 */
function searchOnlyParams(input: SearchEchoInput): { name: string; rendered: string }[] {
  const parts: { name: string; rendered: string }[] = [];
  if (input.query) parts.push({ name: 'query', rendered: `query=${JSON.stringify(input.query)}` });
  if (input.search_mode && input.search_mode !== 'keyword') {
    parts.push({ name: 'search_mode', rendered: `search_mode=${input.search_mode}` });
  }
  if (input.filters && Object.keys(input.filters).length > 0) {
    parts.push({ name: 'filters', rendered: `filters=${JSON.stringify(input.filters)}` });
  }
  parts.push(...worksViewParts(input));
  if (input.sort) parts.push({ name: 'sort', rendered: `sort=${JSON.stringify(input.sort)}` });
  if (input.rerank) parts.push({ name: 'rerank', rendered: 'rerank=true' });
  if (input.sample !== undefined) {
    parts.push({ name: 'sample', rendered: `sample=${input.sample}` });
  }
  if (input.seed !== undefined) {
    parts.push({ name: 'seed', rendered: `seed=${JSON.stringify(input.seed)}` });
  }
  return parts;
}

/**
 * Echo the criteria that actually ran. An `id` lookup echoes `entity_type` and `id` only —
 * echoing a filter the singleton path never applied reads as confirmation that it did, which
 * is the one thing this field exists not to do. Caller text is JSON-encoded, so a line break in
 * it cannot start a heading or end the line the echo renders on. Raw, as the `echo` field
 * carries it; a notice repeating it escapes it for Markdown.
 */
function buildSearchEcho(input: SearchEchoInput): string {
  const parts = [`entity_type=${input.entity_type}`];
  if (input.id) return [...parts, `id=${JSON.stringify(input.id)}`].join(' | ');
  return [...parts, ...searchOnlyParams(input).map((part) => part.rendered)].join(' | ');
}

/**
 * Is this call continuing a paginated traversal rather than opening one? A `cursor` other than
 * `*`, which opens a walk, is the keyword/exact signal — a blank one never reaches the handler, so
 * it is a real continuation; a `page` past the first is the signal for semantic search and a seeded
 * sample, the only listings one survives the handler's preconditions on. Only on a continuing call
 * does a page of zero results mean the traversal is finished — on a first call it means nothing
 * matched, and the two want opposite advice.
 */
function isContinuationPage(input: {
  cursor?: string | undefined;
  page?: number | undefined;
}): boolean {
  return (input.cursor !== undefined && input.cursor !== '*') || (input.page ?? 1) > 1;
}

/**
 * Whether records remain past this page of a `page`-walked listing that reaches `reachable`
 * records — semantic candidates, or a sample's draw. A pointer to the next page appears only
 * then: an exactly full last page has none to point at. (gh #126)
 */
function hasNextPage(page: number, perPage: number, reachable: number): boolean {
  return page * perPage < reachable;
}

export const searchEntitiesTool = tool('openalex_search_entities', {
  description:
    'Search, filter, sort, or retrieve by ID. Covers all OpenAlex entity types (works, authors, sources, institutions, topics, keywords, publishers, funders, awards). Pass `id` to retrieve a single entity; on works it also takes an arXiv ID, found by its arXiv landing page when OpenAlex holds no work under its arXiv DOI, one billed list request. Otherwise, use `query` and/or `filters` for discovery. Filters take a record object; an unambiguous native string such as "primary_location.source.issn:0920-8542" is also accepted when enabled and disclosed in `notice`. Native clauses split on commas outside paired double quotes and the first colon; duplicate keys and bare fragments are rejected. Any filter value sent unquoted must have paired double quotes; balanced search phrases remain valid. Supports keyword search with boolean operators, exact phrase matching, AI semantic search, seeded random samples, and opt-in reranking of works searches (`rerank`, at twice the price). On works, wildcards (`*`, `?`) need search_mode "exact" or a `.search.exact` filter, and a `*` needs three characters before it. Use openalex_resolve_name to resolve names to IDs before filtering. Searches and ID lookups return a curated set of fields by default; pass `select` (an array, or a comma-separated string) to override with specific fields, or `["*"]` for the full record. A page holds `per_page` records and `next_cursor` continues it — semantic search and a seeded `sample` continue with `page` instead; an `id` lookup returns every selected array whole, and `slice` pages one array by count. A works list draws from OpenAlex\'s default view, which leaves out the expansion corpus, pulled (retracted, withdrawn, or removed) works, and components of other works; `corpus`, `include_pulled`, and `include_parts` widen it.',
  sourceUrl:
    'https://github.com/cyanheads/openalex-mcp-server/blob/main/src/mcp-server/tools/definitions/search-entities.tool.ts',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    {
      reason: 'invalid_filter_string',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A native filter string has an incomplete clause or unmatched double quotes.',
      recovery:
        'Pass filters as a record object with one key per field, and pair any double quotes in search phrases.',
      thrownBy: 'service',
    },
    {
      reason: 'duplicate_filter_string_key',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A native filter string repeats an exact key.',
      recovery:
        'A filters record object holds one key per field; combine alternatives with "|", or run separate calls.',
      thrownBy: 'service',
    },
    {
      reason: 'unmatched_quote_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value sent unquoted has an unmatched double quote.',
      recovery: 'Pair double quotes used for a search phrase, or remove the stray quote.',
      thrownBy: 'service',
    },
    {
      reason: 'semantic_per_page_cap',
      code: JsonRpcErrorCode.ValidationError,
      when: `A semantic search (no \`id\`) set per_page above its cap of ${SEMANTIC_PER_PAGE_CAP} on a server with OPENALEX_CLAMP_PER_PAGE=false; with clamping on (the default), it returns ${SEMANTIC_PER_PAGE_CAP} and says so.`,
      recovery: `Reduce per_page to ${SEMANTIC_PER_PAGE_CAP} or less, or switch search_mode to keyword.`,
    },
    {
      reason: 'response_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: "The response's structuredContent or content[] text would exceed 8,000,000 bytes — a wide `select` on a large page, or a record with very long arrays. A page is never shortened to fit.",
      recovery:
        'Rerun with the per_page or slice.limit the error names when it names one, or narrow `select` to the fields you need; for a single oversized record, page its largest array with `slice`.',
    },
    {
      reason: 'semantic_without_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search set search_mode to "semantic" without supplying the `query` it embeds.',
      recovery:
        'Pass the text to match in `query`, or switch search_mode to keyword for a filter-only listing.',
    },
    {
      reason: 'query_without_text',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A keyword or exact search (no `id`) passed a `query` of quote marks, `!`, and spaces alone. OpenAlex answers an empty quoted phrase with the whole catalog.',
      recovery:
        'Put the text to search for in `query`, or omit `query` to list records by `filters` alone.',
    },
    {
      reason: 'semantic_with_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search set search_mode to "semantic" and supplied `cursor`, which OpenAlex rejects on a semantic query.',
      recovery:
        'Drop `cursor` and walk semantic results with `page` (1-based), or switch search_mode to keyword or exact, which paginate by cursor.',
    },
    {
      reason: 'page_without_semantic',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search supplied `page` with neither search_mode "semantic" nor `sample`.',
      recovery:
        'Drop `page` and paginate with `cursor`, set search_mode to "semantic", or pass `sample` with a `seed` — the only searches `page` walks.',
    },
    {
      reason: 'sample_with_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) provided both `sample` and `cursor`.',
      recovery:
        'A sample walks its draw with `page` and a `seed`, not `cursor`; remove `cursor`, or remove `sample`.',
    },
    {
      reason: 'sample_page_without_seed',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) provided `page` 2 or higher with `sample` but no `seed`, which OpenAlex refuses: an unseeded sample redraws on every call, so its pages would overlap.',
      recovery:
        'Pass `seed` to page a sample — an unseeded sample redraws on every call — or drop `page`.',
    },
    {
      reason: 'sample_page_too_deep',
      code: JsonRpcErrorCode.ValidationError,
      when: `A sample page reaches past record ${SAMPLE_MAX_LABEL} (\`page\` × \`per_page\` above ${SAMPLE_MAX_LABEL}), the most of a sample OpenAlex serves by page number.`,
      recovery: `Keep \`page\` × \`per_page\` at or under ${SAMPLE_MAX_LABEL}, with a per_page that divides ${SAMPLE_MAX_LABEL} — 25, 50, or 100 — so the last page ends on record ${SAMPLE_MAX_LABEL}; at per_page 100 that is page 100.`,
    },
    {
      reason: 'sample_with_semantic',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) provided `sample` with search_mode "semantic", which OpenAlex does not sample — it returns the same ranked candidates under every seed.',
      recovery:
        'Switch search_mode to keyword or exact to draw a random sample, or remove `sample` and walk the semantic candidates with `page`.',
    },
    {
      reason: 'sample_with_sort',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) provided both `sample` and `sort`, which OpenAlex refuses together.',
      recovery: 'A random sample has no order to sort by; remove `sort` or remove `sample`.',
    },
    {
      reason: 'rerank_with_semantic',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) set `rerank` with search_mode "semantic", which OpenAlex refuses together.',
      recovery:
        'Set search_mode to keyword or exact to rerank, or drop `rerank`: a semantic search already ranks by meaning.',
    },
    {
      reason: 'rerank_with_sample',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) set both `rerank` and `sample`, which OpenAlex refuses together.',
      recovery: 'Drop `sample` to rerank the top results, or drop `rerank` to draw the sample.',
    },
    {
      reason: 'rerank_with_sort',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) set `rerank` beside a `sort` other than relevance_score alone, which OpenAlex refuses together.',
      recovery:
        'Drop `sort`, or set it to -relevance_score alone, to rerank; or drop `rerank` to keep the sort.',
    },
    {
      reason: 'rerank_without_search',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) set `rerank` with neither `query` nor a `.search` filter, which leaves nothing to rank by.',
      recovery:
        'Add `query`, or a `.search` filter such as title_and_abstract.search, or drop `rerank`.',
    },
    {
      reason: 'seed_without_sample',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search (no `id`) provided `seed` without `sample`.',
      recovery: 'Pass `sample` to enable random sampling, or remove `seed`.',
    },
    {
      reason: 'slice_without_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A search passed `slice` without `id` — slice pages one array of one record.',
      recovery:
        "Pass the record's `id` alongside `slice`, or drop `slice` to run the search; a `windows` entry's `next` call carries both.",
    },
    {
      reason: 'slice_field_not_array',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The `slice` field is `*`, or is not an array on the record at `id` — absent, null, a scalar, or an object.',
      recovery:
        'Name a top-level array field of that record, such as authorships, author_list, referenced_works, or locations; openalex_describe_fields(entity_type, "select") lists the field names.',
    },
    {
      reason: 'works_only_input',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A list request (no `id`) on an entity_type other than works set `corpus`, `include_pulled`, or `include_parts` — `false` included — or `rerank: true`, which OpenAlex accepts on works only.',
      recovery:
        'Drop corpus, include_pulled, include_parts, and rerank, or set entity_type to works: only works have an expansion corpus, pulled works, and components, and only a works search can be reranked. An `id` lookup ignores them.',
    },
    {
      reason: 'id_type_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: '`id` is a native OpenAlex ID whose letter names another entity type than `entity_type`, or a concept ID (C…), a type this server does not serve.',
      recovery:
        'Pass the entity_type the ID letter names — W works, A authors, S sources, I institutions, T topics, P publishers, F funders, G awards. A concept ID (C…) has no entity_type here; search topics for the concept by name with openalex_resolve_name instead.',
      thrownBy: 'service',
    },
    {
      reason: 'id_dot_segment',
      code: JsonRpcErrorCode.ValidationError,
      when: '`id` holds a `.` or `..` path segment, written plainly or percent-encoded.',
      recovery:
        'Pass the identifier itself — an OpenAlex ID, DOI, ORCID, ROR, PMID, PMCID, ISSN, or (on works) arXiv ID — with no relative path segments, or drop `id` and search with `query` or `filters`.',
      thrownBy: 'service',
    },
    {
      reason: 'entity_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Lookup by id matched no OpenAlex entity — for an arXiv ID under entity_type "works", no work carries its 10.48550/arXiv DOI and the lookup by its arXiv landing page found none, found several (`data.candidates`), or failed upstream (`data.fallbackFailedReason`).',
      recovery:
        'Verify the ID format or call openalex_resolve_name to find the correct ID; for an arXiv paper OpenAlex finds under neither its DOI nor its landing page, search works by its title with `query`.',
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
        'Drop every filter on created_date, updated_date, or a from_/to_ form of either, and any sort by created_date or updated_date, then rerun; retrying unchanged will not succeed. On works, publication_date needs no paid plan: filter on publication_date, from_publication_date, or to_publication_date to bound a date range, and sort by publication_date to order by date.',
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
      when: 'OpenAlex was unreachable or unusable — HTTP 503, a connection failure, a body that was empty, HTML, or unparseable JSON, a redirect that loops or points to a non-http(s) location, or a semantic search whose query embedding failed upstream (HTTP 400 `Failed to embed query:`, or semantic search not configured).',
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
      when: 'A filter value contains a comma, which collides with the OpenAlex filter separator, on a field that takes no phrase. Free-text search filters (any `.search` key, such as title.search or abstract.search.exact) and fields matched as whole text (display_name, awards.funder_display_name, awards.funder_award_id, geo.city, geo.region, raw_affiliation_strings, block_key, parsed_longest_name, biblio fields, raw_type fields such as locations.raw_type, and on awards funder_scheme and lead_investigator.affiliation.country) are exempt, as are lead_investigator.given_name, lead_investigator.family_name, and lead_investigator.affiliation.name on awards: a comma there is sent quoted, as part of the phrase.',
      recovery:
        'Use `|` for OR within a filter value (e.g. "2020|2021"), or move a phrase that contains commas into a free-text search filter such as title.search or raw_affiliation_strings.search.exact, or into the `query` parameter.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_range_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A numeric filter (publication_year, cited_by_count, fwci, and the other count, year, and score fields) holds a range OpenAlex cannot read: a negative bound, a reversed range (high bound first), a "!" before a comparison or an open range on most numeric fields, a bound that is not a plain decimal, or two comparisons ANDed in one value.',
      recovery:
        'Write the bound as a non-negative decimal number: >=N, <=N, >N, <N, a..b, a.., or ..b, low bound first. "!" negates an exact value or a closed range a..b on every numeric field.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_country_code',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A country filter (a key ending in country_code, country_codes, or countries) holds a segment that is neither a country code nor a collection ID, such as a misspelled name, an unassigned number, "unknown", or two codes joined by a space ("DE US").',
      recovery: `Pass the country as an ISO 3166-1 alpha-2 code such as DE, US, or GB (an alpha-3 code, numeric code, or English name is converted), or null for records with no country. A group of countries goes in as its collection ID: ${PUBLIC_COUNTRY_GROUPS}. Publishers country_codes, funders country_code, and awards recipient_countries.country_code take no collection ID.`,
      thrownBy: 'service',
    },
    {
      reason: 'mixed_and_or_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter value puts "|" (OR) beside an AND operator — a "+", or a space on a field where words mean AND (on a country field a space is always part of a country name, and inside a language name it is part of the name). OpenAlex splits the value on "|" first and drops every alternative that ANDs more than one value, so no single value can carry both.',
      recovery:
        'Keep "|" and the AND operator in separate filter keys: OR the alternatives in this key and put the AND in a second key that reaches the same values — on works, {"authorships.institutions.country_code": "DE|FR", "institutions.country_code": "US"} matches (DE or FR) and US. The filters object holds each key once, so where no second key fits, run one call per alternative instead.',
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
      when: 'A filter value on wikidata or ids.wikidata lists more than 25 Wikidata IDs, and not every one is a URL in a spelling OpenAlex stores. Funders and publishers store that URL in four spellings, so each ID takes four of the 100 "|" values OpenAlex reads. A longer list of URLs in those spellings goes out, each matching only records stored in the spelling given.',
      recovery: 'Split the list into calls of at most 25 IDs.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex rejected an invalid filter, select, or sort field name (HTTP 400).',
      recovery:
        'The upstream message names the rejected field and suggests close matches. Use openalex_describe_fields(entity_type, context) to browse all valid fields for the given entity type and context.',
      thrownBy: 'service',
    },
    {
      reason: 'collection_not_found',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A filter value names a collection ("col_…") that OpenAlex does not hold, or that is private to another account (HTTP 404).',
      recovery: `Copy the collection ID exactly, since its case counts; a private collection reads as missing unless this server's OpenAlex API key owns it. OpenAlex's public country groups: ${PUBLIC_COUNTRY_GROUPS}.`,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_id_value',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'An entity-ID filter received a value that is not an OpenAlex ID — usually a name (HTTP 400).',
      recovery:
        'Call openalex_resolve_name to turn the name into an OpenAlex ID, then filter by that ID. Entity filters such as authorships.author.id, primary_topic.id, and cites accept IDs only.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_sort_requires_search',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'sort=-relevance_score was used without an active search (HTTP 400).',
      recovery:
        'Sorting by relevance_score requires an active search — add a `query` or a `*.search` filter (e.g. title.search), or choose a concrete sort field such as -cited_by_count or -publication_date.',
      thrownBy: 'service',
    },
    {
      reason: 'query_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex rejected `query` as longer than the text it accepts in keyword and semantic modes (HTTP 400).',
      recovery:
        'On works in keyword mode, move the text to a `fulltext.search` filter, which searches the same fields with no character cap; take out its commas first, since a filter value holding one is matched as a single phrase. Or rerun with search_mode "exact", which has no cap either but turns off stemming. Shorten a semantic query to the limit the upstream message names. Whatever carries the text, the whole request is still limited to 8,190 bytes.',
      thrownBy: 'service',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused a request over the 8,190 bytes it reads (HTTP 400), whichever input carries the length. Bytes are counted after percent-encoding: a quote, a parenthesis, or a "|" takes three, and a letter outside ASCII six or more.',
      recovery:
        'Split the longest list across several calls and merge their results: the OR terms in `query`, or a "|" list in `filters`, which holds at most 100 values. Otherwise shorten the text. A "!" list cannot be split this way, since each call would return what another excludes.',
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
      reason: 'upstream_wildcard_requires_exact',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused a * or ? wildcard in stemmed works search (HTTP 400): the query under search_mode "keyword", or a .search filter that has a .search.exact form.',
      recovery:
        'For `query`, rerun with search_mode "exact", which turns off stemming for every term. For a `.search` filter, use the `.search.exact` key the message names (title.search → title.search.exact). Remove a `*` that is part of a title rather than a wildcard.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_wildcard_prefix_too_short',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused a * wildcard with fewer than three characters before it (HTTP 400), in the query or a .search filter.',
      recovery:
        'Put at least three characters before the `*` (micro*), or remove a `*` that is part of a name, such as A* alone or in quotes; search_mode "exact" does not lift this limit.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_validation_failed',
      code: JsonRpcErrorCode.ValidationError,
      when: 'OpenAlex rejected the request as semantically invalid (HTTP 422).',
      recovery:
        'Read the upstream message for the specific field, then adjust the request to satisfy validation.',
      thrownBy: 'service',
    },
  ],
  inputAliases: { search: 'query', filter: 'filters', entity: 'entity_type', limit: 'per_page' },
  input: z.object({
    entity_type: z.enum(ENTITY_TYPES).describe('Type of scholarly entity to search.'),
    id: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Retrieve a single entity by ID. Supports: OpenAlex ID ("W2741809807", or its OpenAlex record-page or API URL such as "https://openalex.org/works/W2741809807" or "https://api.openalex.org/works/W2741809807"), whose letter must name `entity_type` — W works, A authors, S sources, I institutions, T topics, P publishers, F funders, G awards; DOI ("10.1038/nature12373"; under entity_type "funders", a funder\'s Crossref Funder Registry DOI such as "10.13039/100000001"), ORCID ("0000-0002-1825-0097"), ROR ("https://ror.org/00hx57361" — one ROR can name an institution, a funder, and a publisher, and `entity_type` picks which), PMID ("12345678" or "https://pubmed.ncbi.nlm.nih.gov/12345678"), PMCID ("PMC1234567" or a PubMed Central URL such as "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/"), ISSN ("1234-5678"). Under entity_type "works" an arXiv ID is also accepted ("1706.03762", "hep-th/9901001", "arXiv:1706.03762", an arxiv.org /abs/ or /pdf/ URL, or its DOI "10.48550/arXiv.1706.03762"); a version suffix is dropped and named in `notice`. Under any other entity_type the `id` is sent as written. Keywords are identified by slug rather than a native ID — pass either the slug ("groundwater") or the URL a search returns ("https://openalex.org/keywords/groundwater"). When provided, `query`, `search_mode`, `filters`, `corpus`, `include_pulled`, `include_parts`, `sort`, `rerank`, `sample`, and `seed` are not applied — the returned record is the entity at that ID regardless of them, and the response `notice` names any you passed. `select` still applies: the curated per-entity-type default is returned unless you pass `select` (use `["*"]` for the complete record). Every selected array returns whole; `slice` pages a long one by count. To filter, drop `id` and search. Use openalex_resolve_name to find the ID if unknown.',
      ),
    query: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Text search query. Supports boolean operators (AND, OR, NOT), quoted phrases ("exact match"), wildcards (machin*), fuzzy matching (machin~1), and proximity ("climate change"~5). In keyword and exact modes, exclude a term with NOT, not "!": a "!" at the start is dropped as part of a name ("!Kung San" searches for Kung San) and disclosed in `notice`, except before a quoted phrase or a parenthesis (!"kelp forest"), where OpenAlex reads it as NOT over the whole query. Those modes reject a query of only quote marks, "!", and spaces. A title can be pasted as it is: in a query of several plain words, a `?` ending a word is a question mark, and on works a `*` after one or two characters (A* search algorithm, C*-algebras) is punctuation. A wildcard (machin*, wom?n) needs at least three characters before a `*`, and on works it needs search_mode "exact": the default keyword search refuses an unquoted one in a query of up to three words or with AND, OR, or NOT, and in a longer query reads it as punctuation, which `notice` says. Topics and keywords take no wildcard in any mode; the other types take one in keyword and exact mode. Omit for filter-only queries.',
      ),
    search_mode: optionalEnum(['keyword', 'exact', 'semantic'], 'keyword').describe(
      `Search strategy. "keyword": stemmed full-text (default). "exact": no stemming, matches individual words (use quoted phrases for multi-word exact match), and the mode that takes wildcards on works; on every other entity type OpenAlex runs it as the keyword search. "semantic": AI embedding similarity over a query-dependent candidate set whose size \`meta.count\` reports, at ~1 req/sec, up to ${SEMANTIC_PER_PAGE_CAP} per page, and paginated with \`page\` rather than \`cursor\`.`,
    ),
    filters: filtersInput({ nativeString: true })
      .optional()
      .describe(
        'Filter criteria as field:value pairs. AND across fields (multiple keys). OR within field: pipe-separate ("us|gb"). NOT: prefix "!" ("!us"); a `.search` value that begins with a literal "!" needs double quotes around it ({"title.search": "\\"!Kung\\""}). Range: "2020-2024". Comparison: ">100", "<50". On numeric fields, `>=N`, `<=N`, `a..b`, `a..`, and `..b` are inclusive ranges, sent as OpenAlex\'s hyphen ranges (`N-`, `-N`, `a-b`); a negative bound, a reversed range, or, on most numeric fields, a `!` before a comparison or an open range is rejected. AND within same field: "+"-separate ("us+gb"); inside a `.search` value, a DOI, a date (a timestamp\'s "+00:00" offset), a URL field such as landing_page_url, an exactly matched name (display_name, awards.funder_display_name — "C++", "Erasmus+"), a biblio field (issue "1+2"), awards.funder_award_id, or funder_scheme on awards, "+" is a literal character. A value cannot mix "|" with an AND operator — a "+", or a space between values on an ID, code, or `language` key (a space inside a language name is part of the name, and a country field never reads a space as AND) — OpenAlex splits it on "|" first and drops every alternative that ANDs more than one value, so such a value is rejected; put the AND in a second key instead ("institutions.country_code": "US" beside "authorships.institutions.country_code": "DE|FR" on works). On a field matched as whole text (display_name, awards.funder_display_name, awards.funder_award_id, geo.city, geo.region, raw_affiliation_strings, block_key, biblio fields, raw_type fields such as locations.raw_type, and on awards funder_scheme and lead_investigator.affiliation.country), a space is part of the value: "New York", "!New York", and "New York|Boston" match as written; leave "|" alternatives unquoted. A comma is part of such a value too ("University of California, Berkeley" on raw_affiliation_strings): a value holding one is sent as one quoted phrase, its "+" a literal character. On awards, lead_investigator.given_name, .family_name, and .affiliation.name match by word: a space means AND, and a value holding a comma is sent as one quoted phrase. lead_investigator.affiliation.country holds each funder\'s own spelling, matched case-sensitively and never converted: OR the spellings ("United States|UNITED STATES|USA|US"). On a field matched as whole text, a value with a space at either end is matched both trimmed and as given, and a value can hold double quotes of its own in pairs with no comma between them, though not in a "|" list. Any other value sent as a quoted phrase cannot contain a double quote of its own. A multi-word value on a whole-text field cannot be ANDed with another ("New York+Boston" matches nothing), while one-word values AND with "+" ("journal-article+posted-content" on locations.raw_type); to require two funders or institutions, AND their IDs (awards.funder_id, authorships.institutions.id). Country fields (keys ending in country_code, country_codes, or countries) take ISO 3166-1 alpha-2 codes ("DE"): an alpha-3 code ("DEU"), numeric code ("276"), or English name ("Germany", "South Korea") is converted, "UK" becomes "GB", and a value that is neither a country code nor a collection ID is rejected. A collection ID matches any country in the collection, alone, negated, or in a "|" list ("col_LV29j8URoX" is the EU27, "col_WrLDEu2hj4" the OECD; the error for an unknown country lists the rest), except on publishers `country_codes`, funders `country_code`, and awards `recipient_countries.country_code`. A space there is part of a name, never a separator: "South Korea|Japan" ORs two countries, and "DE US" is rejected. `language` takes ISO 639-1 codes ("en"): an ISO 639-2 code ("eng") or English name ("English") is converted. Two keys that resolve to the same upstream field (an alias and its canonical name, e.g. `year` and `publication_year`) are both applied and AND\'d, so they narrow rather than override each other. In a `.search` value, `*` and `?` read as they do in `query`, so a title can be pasted there too. On works, a wildcard goes in the `.search.exact` key where there is one (title.search.exact, not title.search): abstract, display_name, fulltext, title, title_abstract_keywords, title_and_abstract, and raw_affiliation_strings have one, while keyword.search and raw_author_name.search take a wildcard as written. Topics and keywords take no wildcard in any `.search` filter. A wildcard `*` needs three characters before it in any `.search` value. doi_starts_with takes one DOI prefix: a "|" list of prefixes is rejected, while "!" excludes one or more ("!10.1038|10.1126"). The Wikidata fields take Q-IDs or Wikidata URLs, joined with "|". On funders and publishers each is matched in every spelling OpenAlex stores, up to 25 per key; a longer list must be URLs as OpenAlex records hold them, and each then matches only records stored in the spelling given. Use OpenAlex IDs (not names) for entity filters — resolve names first. Common keys: `openalex` (filter by entity ID, e.g. {"openalex": "W123|W456"}), `cites` (works citing a given work), `publication_year` (range "2020-2024"), `authorships.author.id`, `type`, `is_oa`. Boolean values, non-negative numbers, nested objects (`{"authorships":{"author":{"id":"A1"}}}` reads as `authorships.author.id`), and a key wrapped in quotes are read as string values under dotted keys and disclosed in `notice`, except that a non-negative whole number at the top level is sent as its decimal text without a notice. null, arrays, empty objects, negative or exponent numbers, and two keys naming one field are rejected.',
      ),
    corpus: optionalEnum(CORPUS_VALUES).describe(
      'Which works corpus a works list draws from. Omitted, OpenAlex\'s default view applies: the curated core, leaving out the expansion corpus (a one-time layer of mostly dataset and single-repository records, `is_xpac`), pulled works, and components of other works. "core" is that default; "expansion" lists only expansion works; "all" lists core and expansion together. No value brings back pulled works — `include_pulled` does — and `include_parts` brings back components. Works lists only: a list request on another entity_type fails as works_only_input, and an `id` lookup ignores it, since a single work answers under any view. A `cursor` does not carry it: send the same value on every page, since a page fetched without it comes from the default view.',
    ),
    include_pulled: z
      .boolean()
      .optional()
      .describe(
        "true brings back pulled works — retracted, withdrawn, or removed — which OpenAlex's default view leaves out of works lists under every `corpus`; false keeps them out even where a filter would bring them back (`is_retracted`, `is_pulled`, `pull_notice_works`, or an ID filter such as `openalex` or `doi`). Omitted, the default view applies. Works lists only: a list request on another entity_type fails as works_only_input, and an `id` lookup ignores it. A `cursor` does not carry it: send the same value on every page.",
      ),
    include_parts: z
      .boolean()
      .optional()
      .describe(
        "true brings back components of other works — a figure or data file with its own DOI, a book's front matter, single records of a data series — which OpenAlex's default view leaves out of works lists; false keeps them out even where a filter would bring them back (`has_parent_work`, `parent_works`, `lineage`, or an ID filter such as `openalex` or `doi`). Omitted, the default view applies. Works lists only: a list request on another entity_type fails as works_only_input, and an `id` lookup ignores it. A `cursor` does not carry it: send the same value on every page.",
      ),
    sort: z
      .string()
      .optional()
      .describe(
        'Sort field. Prefix with "-" for descending. Comma-separate for a multi-key sort, applied left to right, with the "-" prefix set per key ("-publication_year,cited_by_count" sorts by year descending, then citations ascending). Common: "cited_by_count", "-publication_date", "-relevance_score" (default when query present). Note: when combined with a keyword query, an explicit sort overrides relevance ranking entirely — top results may be highly cited but only tangentially on-topic. Use "-relevance_score" or omit sort to keep the most relevant results first. "-relevance_score" requires an active search via `query` or a `.search` filter such as title.search — passing it without one will fail. Not combinable with `sample` — a search passing both is rejected. With `rerank`, only "-relevance_score" alone is accepted.',
      ),
    rerank: z
      .boolean()
      .default(false)
      .describe(
        "true has OpenAlex reorder the top 100 results of a works search by how well each one answers it, judged by a model from the work's title, venue, year, and type, and adds the model's `rerank_score` (its probability that the work is relevant) to each record it ranked, whatever `select` names. Use it for a plain-language question, where the keyword ranking can lead with works that only mention the words. It doubles the price of every page OpenAlex reranks, to $0.002 instead of $0.001; a page it does not rerank costs the usual $0.001. Results past 100 keep the normal relevance order: `meta.reranked` and `notice` say which records were not reranked. A `per_page` that divides 100 (20, 25, 50, 100) keeps them off the reranked pages; on a page that crosses result 100, OpenAlex can repeat a work. Needs `query` in keyword or exact mode, or a `.search` filter; rejected with semantic search, `sample`, a `sort` other than relevance, or another entity_type. An `id` lookup ignores it. A `cursor` does not carry it: send it on every page.",
      ),
    select: selectInput
      .optional()
      .describe(
        'OpenAlex top-level field names to return. Always returned: `id`, `display_name` — additional fields you list are appended. A curated default per entity type applies to both searches and single-entity (`id`) lookups; pass field names to override it, or `["*"]` to retrieve the complete record (every field). Only top-level fields project. A nested name returns the top-level object holding it, with a notice: `h_index`, `i10_index`, `2yr_mean_citedness` → `summary_stats` (authors, sources, institutions, publishers, funders); on works `is_oa`, `oa_status`, `oa_url`, `any_repository_has_fulltext` → `open_access`; and any dotted name whose first segment is a top-level field (`primary_location.source.display_name` → `primary_location`, `authorships.author` → `authorships` — `author_list` is the compact form). A name holding commas is split on them (`["doi,title"]`), and a comma-separated string is accepted too (`"doi,title"`, when OPENALEX_SELECT_STRING_INPUT is on), both disclosed in `notice`. On sources, `publisher` returns `host_organization_name`: the publisher of a journal, the hosting institution of a repository, and null on most sources. On works, `author_list` returns each author in authorship order as `{id, display_name, orcid}` (`orcid` null when absent), a compact alternative to `authorships`, which also carries institutions and affiliations; neither the default nor `["*"]` includes it. Invalid field names produce an error identifying the rejected field. A wide projection on a large page makes a large response, so name the fields you need. Not applied with `slice`. Example: ["doi", "author_list", "primary_topic"].',
      ),
    per_page: pageSizeSchema(PER_PAGE_CAP)
      .optional()
      .describe(
        `Results per page. Default ${PER_PAGE_DEFAULT}, or under \`sample\` the sample size up to ${PER_PAGE_CAP}, so a sample of ${PER_PAGE_CAP} or fewer returns whole in one call. A larger value returns at most ${PER_PAGE_CAP} and says so — at most ${SEMANTIC_PER_PAGE_CAP} under search_mode "semantic", which OpenAlex also limits to about 1 request per second. A server set to OPENALEX_CLAMP_PER_PAGE=false rejects a value over either cap instead. An \`id\` lookup ignores page size.`,
      ),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Pagination cursor from a previous response. Pass to get the next page. Omit it on the first call. Keyword and exact modes only — semantic search walks its candidates with `page`, and a `cursor` sent with it is rejected. A cursor does not carry `corpus`, `include_pulled`, `include_parts`, or `rerank`: send the values the first page used with every cursor.',
      ),
    page: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        `Page number (1-based) for semantic search and for a seeded \`sample\`, the two searches that paginate with \`page\` instead of \`cursor\`. Semantic search ranks a query-dependent candidate set whose size \`meta.count\` reports, so the last reachable page is ceil(meta.count / per_page) — e.g. page 14 for a count of 70 with per_page=5. A sample draws min(sample, meta.count) records, so its last page is ceil(min(sample, meta.count) / per_page); \`page\` 2 and up of a sample requires \`seed\`, and OpenAlex serves only its first ${SAMPLE_MAX_LABEL} records, so a page × per_page above ${SAMPLE_MAX_LABEL} is rejected. Passing it with any other search is rejected.`,
      ),
    sample: countSchema(1, SAMPLE_MAX)
      .optional()
      .describe(
        `Return a random sample of this many entities matching the filters, up to ${SAMPLE_MAX_LABEL}; a larger value draws ${SAMPLE_MAX_LABEL} and says so (rejected instead on a server set to OPENALEX_CLAMP_PER_PAGE=false). The sample comes back \`per_page\` records at a time — by default the whole sample up to ${PER_PAGE_CAP} — and a larger one is walked with \`page\` and a \`seed\`, which fixes the draw; without \`seed\` only its first page is returned. \`meta.count\` stays the population matching the filters. Keyword and exact modes only: OpenAlex does not sample a semantic search, so \`sample\` with search_mode "semantic" is rejected. Cannot be combined with \`cursor\` or \`sort\` — a sample has no order, and a search passing either is rejected. Useful for unbiased exploration: spot-checking filter correctness, stratified review prompts, or generating exploration sets without bias toward most-cited.`,
      ),
    seed: z
      .string()
      .optional()
      .describe(
        'Deterministic seed for `sample`. Same seed + same filters = the same draw, page for page — required to walk a sample larger than one page with `page`, and worth passing whenever reproducibility matters. Has no effect without `sample`, and a search that passes it alone is rejected. An empty string is read as no seed.',
      ),
    slice: blankableObject(
      z.object({
        field: z
          .string()
          .describe(
            'Top-level array field to page, such as "authorships", "author_list", or "referenced_works". Leave it empty to skip slicing.',
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('0-based index of the first element to return.'),
        limit: countSchema(1, SLICE_LIMIT_CAP)
          .default(SLICE_LIMIT_DEFAULT)
          .describe(
            `Elements to return. Default ${SLICE_LIMIT_DEFAULT}; a larger value returns at most ${SLICE_LIMIT_CAP.toLocaleString('en-US')} and says so (rejected instead on a server set to OPENALEX_CLAMP_PER_PAGE=false).`,
          ),
      }),
    ).describe(
      'Page one array of the record at `id`: returns `id`, `display_name`, and `limit` elements of `field` from `offset` — fewer only at the array end — with the window in `windows`, whose `next` call repeats `limit` from the following offset. Requires `id`; replaces `select`. An offset at or past the end returns an empty window. A 100-author list cap can be continued on the singleton; at 5,000 stored authors the byline remains possibly capped, but `next` is null once stored entries are exhausted.',
    ),
  }),
  output: z.object({
    meta: z
      .object({
        count: z
          .number()
          .describe(
            'Total results matching the query/filters — under `sample` too, whose draw holds min(sample, count) records. Under search_mode "semantic" it is instead the size of the ranked candidate set — the most results `page` can reach — not an exhaustive match total.',
          ),
        per_page: z
          .number()
          .describe(
            'Page size OpenAlex echoed for this request — the applied per_page after clamping or its default, not the number of records returned. A singleton reports 1. A short or exhausted page carries fewer records than this.',
          ),
        next_cursor: z
          .string()
          .nullable()
          .describe(
            'Cursor for the next page; pass it back unchanged as `cursor`. null when no further page exists — always under semantic search and `sample`, which continue with `page` — except on a final page that exactly fills `per_page`: OpenAlex still returns a cursor there, and it leads to an empty page. On a page marked `timed_out`, null is not the end of the matches.',
          ),
        timed_out: timedOutOutputSchema,
        merged_ids: mergedIdsOutputSchema,
        reranked: rerankedOutputSchema,
        rerank_reason: rerankReasonOutputSchema,
      })
      .describe('Result metadata including pagination.'),
    results: z
      .array(
        z
          .object({
            id: z
              .string()
              .describe(
                'OpenAlex ID URL (e.g., "https://openalex.org/W2741809807"). `windows` names records by the bare ID ("W2741809807"); a keyword keeps its URL.',
              ),
            display_name: z
              .string()
              .nullable()
              .describe(
                'Entity name or work title. null when OpenAlex holds no title for the record (paratext works and other untitled entries) — use `id` to identify it.',
              ),
          })
          .loose()
          .describe(
            'A single OpenAlex entity record. `id` is always present and `display_name` is always returned (though it may be null); additional fields vary by entity_type and `select`.',
          ),
      )
      .describe(
        'OpenAlex entity objects. Text values are plain text — HTML entities decoded, HTML/JATS/MathML markup removed — except identifier and URL fields such as `id`, `doi`, `ids`, and `*_url`, returned exactly as OpenAlex stores them; an abstract arrives reconstructed as `abstract` (null when OpenAlex has none), and a selected `author_list` as one `{id, display_name, orcid}` entry per author. Additional fields depend on entity_type and select. Possibly capped author arrays and `slice` windows are in `windows`.',
      ),
    windows: windowsOutputSchema,
  }),

  // Agent-facing context for the success path — the query/filters as parsed, the
  // total match count, and recovery guidance for empty results. Populated via
  // ctx.enrich(...) so it reaches structuredContent and content[] alike.
  enrichment: {
    echo: z
      .string()
      .describe(
        'Compact echo of the criteria that actually ran (entity_type, query, filters, corpus, include_pulled, include_parts, sort, rerank, search_mode) — surfaces what was searched when results are empty. An `id` lookup echoes entity_type and id alone, because the search criteria are not applied on that path.',
      ),
    totalCount: z.number().describe('Total results matching the query/filters across all pages.'),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance notice. Set when per_page, sample, or slice.limit was clamped (requested and applied sizes), a `!` at the start of `query` was dropped or ran as NOT, a native filter string was converted, the filters record was normalized (booleans, numbers, nested objects, or quoted keys; it names the keys), a Wikidata list too long to send in every stored spelling went out in the spellings given alone (it names the key), bare RORs went out as given because the request had no room for their URLs (it names the key), OpenAlex dropped a wildcard from a longer stemmed works search (it names the word and the exact search that expands it), a `select` name was widened to its top-level parent or a comma-joined name was split, an arXiv ID's version was dropped or the ID was found by its billed landing-page lookup, an `id` lookup was answered by the record its OpenAlex ID was merged into (naming both IDs; a list page reports merged IDs in `meta.merged_ids` instead), a first call has no matches, a continuation is exhausted, an id lookup ignores search criteria, `rerank` returned records OpenAlex did not rerank, semantic search reports a candidate total and whether a later `page` holds more, a sample draws more than one page (the next `page`, its last page, or that `seed` makes it pageable), OpenAlex stopped the search early (`meta.timed_out`), in place of the no-matches, exhausted, candidate-total, and sample-size notices (what is partial, and how to let it finish), an author array is possibly capped (100 list entries or 5,000 stored singleton entries), a slice offset is past the end, or slice replaces select. Absent otherwise.",
      ),
    budget: z
      .object({
        costUsd: z
          .number()
          .describe(
            'USD this call spent. 0 for an `id` lookup by an OpenAlex ID, DOI, ORCID, ROR, PMID, ISSN, keyword slug, or arXiv ID whose 10.48550 DOI OpenAlex holds — OpenAlex does not bill those single-entity fetches, so batching known IDs beats paging a filtered list. OpenAlex bills like one list request an `id` carrying characters past the identifier itself (`W2741809807#x` still returns W2741809807), and an arXiv ID no work carries the 10.48550 DOI of, found by its landing page.',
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
        'What this call cost against the OpenAlex daily budget and what is left of it. Price a full traversal before committing to it: `totalCount` ÷ `per_page` × `costUsd` against `remainingUsd`. Absent when OpenAlex omitted the accounting headers.',
      ),
  },

  enrichmentTrailer: {
    echo: { label: 'Query' },
    totalCount: { label: 'Total' },
    budget: { render: renderBudgetTrailer },
  },

  async handler(parsedInput, ctx) {
    const { filters: normalized, ...rest } = parsedInput;
    const search_mode = unwrapOptionalEnum(
      rest.search_mode,
      'openalex_search_entities',
      'search_mode',
      ctx,
      'keyword',
    );
    const corpus = unwrapOptionalEnum(rest.corpus, 'openalex_search_entities', 'corpus', ctx);
    const input = {
      ...rest,
      search_mode,
      corpus,
      filters: normalized?.value,
      // A form client sends `""` for a text field left empty. OpenAlex takes a whitespace-only
      // seed, so only `""` is no seed; a whitespace-only sort names no key and is never sent.
      seed: rest.seed || undefined,
      sort: rest.sort?.trim() ? rest.sort : undefined,
    };
    if (normalized?.fromNativeString) {
      ctx.log.info('Converted native filter string', { tool: 'openalex_search_entities' });
      filterStringConversions.add(1, { [ATTR_MCP_TOOL_NAME]: 'openalex_search_entities' });
    }
    const filterRepairs = discloseFilterRepairs(normalized, 'openalex_search_entities', ctx);
    // A form client sends an empty `slice.field` for an unset slice; an empty field is no slice.
    const slice = input.slice?.field ? input.slice : undefined;
    if (slice && !input.id) {
      throw ctx.fail(
        'slice_without_id',
        '`slice` pages one array of the record at `id`, and no `id` was supplied.',
        { slice },
      );
    }
    // `*` would fetch the full record only to find no field of that name; refuse it up front.
    if (slice?.field === '*') {
      throw ctx.fail(
        'slice_field_not_array',
        '`slice.field` is `*`, which names every field rather than one array.',
        { field: slice.field, id: input.id },
      );
    }

    // An `id` lookup sends no query, and a semantic search reads a leading `!` as text.
    const searched: { notice?: string; query: string | undefined } | undefined =
      input.id || input.search_mode === 'semantic' || input.query === undefined
        ? { query: input.query }
        : readSearchText(input.query);
    if (!searched) {
      throw ctx.fail(
        'query_without_text',
        '`query` holds no text to search for, only quote marks, `!`, or spaces.',
        { query: input.query },
      );
    }

    /**
     * Reject list-query parameter combinations OpenAlex cannot serve. Every check here
     * constrains a *list* query. `id` takes the singleton path in `OpenAlexService.search()`,
     * which reads only `entity_type`, `id`, and `select` — so search_mode, per_page, cursor,
     * page, sample, and seed are unread there, and rejecting an ID lookup over how they relate
     * to each other fails it on constraints it never met. The dropped-parameter notice below
     * reports them instead. The `id` predicate mirrors the service's own truthiness branch.
     */
    // `per_page` as the caller set it, or its default: the whole sample up to a page, else 25.
    const requestedPerPage =
      input.per_page ??
      (input.sample !== undefined ? Math.min(input.sample, PER_PAGE_CAP) : PER_PAGE_DEFAULT);
    if (!input.id) {
      // Semantic search matches an embedding of the query text, so with no query there is
      // nothing to embed — the request silently degraded to a plain unfiltered listing whose
      // echo still advertised `search_mode=semantic`.
      if (input.search_mode === 'semantic' && !input.query) {
        throw ctx.fail(
          'semantic_without_query',
          'Semantic search needs `query` text to embed — none was supplied.',
          { searchMode: input.search_mode },
        );
      }

      // With clamping on, an over-cap semantic page size clamps below instead. A semantic sample
      // is refused below as `sample_with_semantic` whatever its page size, which the sample sets.
      if (
        input.search_mode === 'semantic' &&
        input.sample === undefined &&
        requestedPerPage > SEMANTIC_PER_PAGE_CAP &&
        !getServerConfig().clampPerPage
      ) {
        throw ctx.fail(
          'semantic_per_page_cap',
          `Semantic search supports at most ${SEMANTIC_PER_PAGE_CAP} results per page. Reduce per_page or switch search_mode.`,
          { searchMode: input.search_mode, perPage: requestedPerPage, cap: SEMANTIC_PER_PAGE_CAP },
        );
      }

      // OpenAlex answers `search.semantic` plus a cursor with a 400 ("Cursor pagination is not
      // supported with semantic search"), so forwarding it spends a round trip to learn that.
      if (input.search_mode === 'semantic' && input.cursor !== undefined) {
        throw ctx.fail(
          'semantic_with_cursor',
          'Semantic search does not accept `cursor` — walk its candidates with `page` (1-based) instead.',
          { searchMode: input.search_mode, cursor: input.cursor },
        );
      }

      // The inverse: `page` walks semantic candidates and samples only, and OpenAlex ignores it on
      // a cursor traversal — silently returning page 1 again rather than the page asked for.
      if (
        input.page !== undefined &&
        input.search_mode !== 'semantic' &&
        input.sample === undefined
      ) {
        throw ctx.fail(
          'page_without_semantic',
          `\`page\` applies to semantic search and samples only — search_mode is "${input.search_mode}" with no \`sample\`, which paginates with \`cursor\`.`,
          { searchMode: input.search_mode, page: input.page },
        );
      }

      if (input.sample !== undefined && input.cursor !== undefined) {
        throw ctx.fail(
          'sample_with_cursor',
          '`sample` cannot be combined with `cursor` — a seeded sample pages with `page`.',
          { sample: input.sample, cursor: input.cursor },
        );
      }

      // OpenAlex ignores `sample` and `seed` under `search.semantic` and returns the ranked page,
      // so forwarding the pair would label a relevance ranking as a random sample. The population
      // request would also carry `cursor=*` beside `search.semantic`, which upstream rejects.
      // Checked ahead of the sample-paging checks below: a semantic sample is wrong at any page.
      if (input.sample !== undefined && input.search_mode === 'semantic') {
        throw ctx.fail(
          'sample_with_semantic',
          'Semantic search does not sample — OpenAlex returns the same ranked candidates under every seed.',
          { sample: input.sample, searchMode: input.search_mode },
        );
      }

      // OpenAlex answers any sort beside `sample` with a 400 ("sample does not work with sort").
      if (input.sample !== undefined && input.sort !== undefined) {
        throw ctx.fail(
          'sample_with_sort',
          'A random sample cannot be sorted — `sample` cannot be combined with `sort`.',
          { sample: input.sample, sort: input.sort },
        );
      }

      if (input.seed !== undefined && input.sample === undefined) {
        throw ctx.fail(
          'seed_without_sample',
          '`seed` is only meaningful with `sample` — pass `sample` to enable random sampling.',
          { seed: input.seed },
        );
      }

      // OpenAlex serves page 1 of an unseeded sample and refuses the rest (HTTP 400): each call
      // redraws it.
      if (input.sample !== undefined && (input.page ?? 1) > 1 && input.seed === undefined) {
        throw ctx.fail(
          'sample_page_without_seed',
          '`page` walks a sample only with `seed` — an unseeded sample redraws on every call, so its pages would overlap.',
          { sample: input.sample, page: input.page },
        );
      }

      // OpenAlex serves the first 10,000 records of a sample by page number and answers a page
      // past them with a 400, even inside a smaller draw. Measured at the per_page the call
      // will send, which a clamp can only lower.
      const sentPerPage = Math.min(requestedPerPage, PER_PAGE_CAP);
      if (
        input.sample !== undefined &&
        input.page !== undefined &&
        input.page * sentPerPage > SAMPLE_MAX
      ) {
        const last = input.page * sentPerPage;
        throw ctx.fail(
          'sample_page_too_deep',
          `Page ${input.page} at per_page ${sentPerPage} reaches record ${last.toLocaleString('en-US')}, past the first ${SAMPLE_MAX_LABEL} records OpenAlex serves from a sample.`,
          { sample: input.sample, page: input.page, perPage: sentPerPage, maxRecords: SAMPLE_MAX },
        );
      }

      const worksOnly = worksOnlyFailure(
        input.entity_type,
        input,
        'works lists',
        input.rerank ? ['rerank'] : [],
      );
      if (worksOnly) throw ctx.fail('works_only_input', worksOnly.message, worksOnly.data);

      // OpenAlex answers each of these beside `rerank` with a 400.
      if (input.rerank) {
        if (input.search_mode === 'semantic') {
          throw ctx.fail(
            'rerank_with_semantic',
            '`rerank` cannot be combined with search_mode "semantic", which already ranks by meaning.',
            { searchMode: input.search_mode },
          );
        }
        if (input.sample !== undefined) {
          throw ctx.fail(
            'rerank_with_sample',
            '`rerank` cannot be combined with `sample`, which returns records in random order.',
            { sample: input.sample },
          );
        }
        if (input.sort !== undefined && normalizeSort(input.sort) !== 'relevance_score:desc') {
          throw ctx.fail(
            'rerank_with_sort',
            `\`rerank\` orders results by relevance, so it cannot be combined with \`sort\` ${quoteCallerText(input.sort)}.`,
            { sort: input.sort },
          );
        }
        if (!searched.query && !Object.keys(input.filters ?? {}).some(isFreeTextSearchKey)) {
          throw ctx.fail(
            'rerank_without_search',
            '`rerank` needs a search to rank by, and neither `query` nor a `.search` filter was supplied.',
          );
        }
      }
    }

    const semantic = input.search_mode === 'semantic';
    // An `id` lookup draws no sample, so its `sample` is neither clamped nor disclosed.
    const sample =
      input.id || input.sample === undefined
        ? undefined
        : clampCount(
            {
              input: 'sample',
              requested: input.sample,
              maximum: SAMPLE_MAX,
              tool: 'openalex_search_entities',
            },
            ctx,
          );
    const appliedSample = sample?.applied ?? input.sample;
    const pageSize = input.id
      ? { applied: requestedPerPage, notice: undefined }
      : clampCount(
          {
            input: 'per_page',
            requested: requestedPerPage,
            maximum: semantic ? SEMANTIC_PER_PAGE_CAP : PER_PAGE_CAP,
            ...(semantic && { maximumLabel: 'semantic-search maximum' }),
            tool: 'openalex_search_entities',
          },
          ctx,
        );
    const sliceLimit = slice
      ? clampCount(
          {
            input: 'slice.limit',
            requested: slice.limit,
            maximum: SLICE_LIMIT_CAP,
            tool: 'openalex_search_entities',
          },
          ctx,
        )
      : undefined;
    if (input.select?.converted) recordSelectStringConversion('openalex_search_entities', ctx);
    const service = getOpenAlexService();
    const result = await service.search(
      {
        entityType: input.entity_type,
        id: input.id,
        query: searched.query,
        searchMode: input.search_mode,
        filters: input.filters,
        ...worksView(input),
        sort: input.sort,
        ...(input.rerank && { rerank: true }),
        select: slice ? [slice.field] : input.select?.value,
        perPage: pageSize.applied,
        cursor: input.cursor,
        page: input.page,
        sample: appliedSample,
        seed: input.seed,
      },
      ctx,
    );

    ctx.log.info('Search completed', {
      entityType: input.entity_type,
      id: input.id,
      query: searched.query,
      resultCount: result.results.length,
      totalCount: result.meta.count,
    });

    const echo = buildSearchEcho({ ...input, query: searched.query, sample: appliedSample });
    ctx.enrich({ echo, totalCount: result.meta.count });

    const notices: string[] = [];
    if (sample?.notice) notices.push(sample.notice);
    if (pageSize.notice) notices.push(pageSize.notice);
    if (sliceLimit?.notice) notices.push(sliceLimit.notice);
    if (searched.notice) notices.push(searched.notice);
    // The projection that ran: a slice replaces `select` with its one field.
    const selected = describeSelect(input.entity_type, slice ? [slice.field] : input.select?.value);
    notices.push(...selected.notices);
    if (normalized?.fromNativeString) {
      notices.push('Converted native filter string to a filters record object.');
    }
    if (filterRepairs) notices.push(filterRepairs);
    const wikidataNotice = input.id ? undefined : storedWikidataListNotice(input.filters);
    if (wikidataNotice) notices.push(wikidataNotice);
    const rorNotice = unmatchedRorNotice(result.unmatchedRorKeys);
    if (rorNotice) notices.push(rorNotice);
    // An `id` lookup searches nothing.
    const wildcardNotice = input.id
      ? undefined
      : droppedWildcardNotice({
          entityType: input.entity_type,
          filters: input.filters,
          query: searched.query,
          searchMode: input.search_mode,
        });
    if (wildcardNotice) notices.push(wildcardNotice);

    // An `id` read as an arXiv ID says what the lookup dropped (a version) or spent (the billed
    // landing-page lookup); only an `id` lookup carries `arxiv`.
    const arxivNotice = result.arxiv && arxivResolutionNotice(result.arxiv);
    if (arxivNotice) notices.push(arxivNotice);
    // OpenAlex answers a merged-away ID with the surviving record and says nothing of it.
    const merge = input.id && result.results[0] && idMerge(input.id, result.results[0].id);
    if (merge) notices.push(mergedIdNotice(merge));

    if (input.rerank && !input.id && result.results.length > 0) {
      const notReranked = rerankNotice(result.meta, result.results);
      if (notReranked) notices.push(notReranked);
    }

    // An `id` lookup always returns its one record or throws, so it never reaches the
    // empty-results notice — the two branches are exclusive, and the dropped-parameter
    // warning is the more useful of the two on that path.
    const ignored = input.id ? searchOnlyParams(input).map((part) => part.name) : [];
    if (ignored.length > 0) {
      const [verb, pronoun] = ignored.length === 1 ? ['was', 'it'] : ['were', 'them'];
      notices.push(
        `\`id\` takes precedence — ${ignored.join(', ')} ${verb} not applied, and the record below is the entity at that ID regardless of ${pronoun}. Drop \`id\` to run ${pronoun} as a search.`,
      );
    } else if (result.meta.timed_out) {
      // A page OpenAlex stopped early shows neither that nothing matched, nor the end of a walk, nor
      // the size of a sample or candidate set, so one notice takes the place of all of those.
      notices.push(
        partialResultNotice({
          entityType: input.entity_type,
          holds: 'records',
          query: searched.query,
          searchMode: input.search_mode,
          filters: input.filters,
          sample: sample && {
            seeded: input.seed !== undefined,
            stopped: result.stoppedSampleRequest,
          },
        }),
      );
    } else if (result.results.length === 0) {
      // A notice is authored Markdown, so the caller text the echo repeats is escaped in it.
      const criteria = escapeMarkdown(echo);
      notices.push(
        isContinuationPage(input)
          ? `Pagination exhausted for ${criteria} — the previous page was the last, so this one came back empty. Stop paging rather than broadening the search.`
          : `No matches for ${criteria}. Try broadening the query, removing filters, or switching search_mode.`,
      );
    }

    /**
     * Semantic search and samples carry no `next_cursor`, so these notices are their only
     * continuation signal. The empty page past the last carries the exhausted advice above alone,
     * and a page OpenAlex stopped early the partial-result notice.
     */
    const page = input.page ?? 1;
    const exhausted = result.results.length === 0 && isContinuationPage(input);
    const complete = !result.meta.timed_out;

    // `meta.count` reports the ranked candidate set under semantic search, not the population
    // matching the query. Its size is query-dependent (OpenAlex serves 70 for some queries,
    // 50 for others), so the notice states the count it got rather than a fixed ceiling.
    if (!input.id && semantic && complete && !exhausted) {
      const continuation = hasNextPage(page, pageSize.applied, result.meta.count)
        ? ` Continue with \`page: ${page + 1}\` for the rest of the candidates.`
        : result.results.length > 0
          ? ' The candidate set ends on this page.'
          : '';
      notices.push(
        `Semantic search ranks a candidate set rather than every match, so \`meta.count\` (${result.meta.count}) is the number of candidates \`page\` can reach, not the total number of matching records.${continuation}`,
      );
    }

    // `meta.count` stays the population under `sample`; the draw is the smaller of the two. A
    // draw that fits one page needs no notice — the page holds all of it.
    const drawn = sample && complete ? Math.min(sample.applied, result.meta.count) : 0;
    if (result.results.length > 0 && drawn > pageSize.applied) {
      const size = `${drawn.toLocaleString('en-US')} records`;
      // OpenAlex serves no sample page reaching past record 10,000, so at a per_page that does not
      // divide 10,000 the records after its last whole page are out of reach at that size.
      const reachable = Math.min(
        drawn,
        Math.floor(SAMPLE_MAX / pageSize.applied) * pageSize.applied,
      );
      notices.push(
        input.seed === undefined
          ? `This sample draws ${size}, more than one page of ${pageSize.applied}, so only its first page is returned. Pass a \`seed\` to fix the draw and walk it with \`page\` — an unseeded sample redraws on every call.`
          : hasNextPage(page, pageSize.applied, reachable)
            ? `This seeded sample draws ${size}, ${pageSize.applied} per page; continue with \`page: ${page + 1}\` and the same \`seed\`.`
            : reachable < drawn
              ? `This seeded sample draws ${size}, ${pageSize.applied} per page, and this is the last page OpenAlex serves at that size. Records ${(reachable + 1).toLocaleString('en-US')}–${drawn.toLocaleString('en-US')} are reachable only at a per_page that divides ${SAMPLE_MAX_LABEL}, such as 25, 50, or 100.`
              : `This seeded sample draws ${size}, ${pageSize.applied} per page; the draw ends on this page.`,
      );
    }

    if (slice && input.select) {
      notices.push(
        '`slice` returns only `id`, `display_name`, and the sliced field, so `select` was not applied.',
      );
    }

    const context = {
      entityType: input.entity_type,
      meta: {
        count: result.meta.count,
        per_page: result.meta.per_page,
        next_cursor: result.meta.next_cursor,
        ...(result.meta.timed_out && { timed_out: result.meta.timed_out }),
        ...(result.meta.merged_ids && { merged_ids: result.meta.merged_ids }),
        ...(result.meta.reranked !== undefined && { reranked: result.meta.reranked }),
        ...(result.meta.rerank_reason !== undefined && {
          rerank_reason: result.meta.rerank_reason,
        }),
      },
      noun: RESULT_NOUN,
      echo,
      totalCount: result.meta.count,
      totalLabel: 'Total',
      notices,
    };

    let outcome: PageOutcome;
    // A slice without an `id` was refused as `slice_without_id`, so `input.id` only narrows here.
    if (slice && sliceLimit && input.id) {
      // The one-field projection lands under its record key — `authors` arrives as `authorships`,
      // and `author_list` as itself.
      const field = selectRecordKey(input.entity_type, slice.field);
      const [record] = result.results;
      const items = record?.[field];
      if (!record || !Array.isArray(items)) {
        throw ctx.fail(
          'slice_field_not_array',
          `${quoteCallerText(slice.field)} is not an array on the record at ${quoteCallerText(input.id)}.`,
          { field: slice.field, id: input.id },
        );
      }
      if (slice.offset > items.length) {
        notices.push(
          `slice.offset ${slice.offset} is past the end of \`${field}\`, which holds ${items.length} element(s), so nothing follows.`,
        );
      }
      outcome = buildSlicePage({
        ...context,
        record,
        field,
        offset: slice.offset,
        limit: sliceLimit.applied,
      });
    } else {
      outcome = buildRecordPage({
        ...context,
        records: result.results,
        path: input.id ? 'lookup' : 'list',
        continuation: semantic || sample ? 'page' : 'cursor',
        page,
        widenedFields: selected.widenedFields,
      });
    }
    if (outcome.kind === 'too_large') {
      throw ctx.fail('response_too_large', outcome.message, outcome.data);
    }

    if (outcome.notice) ctx.enrich.notice(outcome.notice);
    return outcome.page;
  },

  format: (result) => formatRecordPage(result, RESULT_NOUN),
});
