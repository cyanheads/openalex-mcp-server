/**
 * @fileoverview Aggregation tool for trend and distribution analysis via OpenAlex group_by.
 * @module mcp-server/tools/definitions/analyze-trends.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { discloseFilterRepairs, filtersInput } from '@/mcp-server/tools/filters-input.js';
import { mergedIdsOutputSchema, renderMergedIds } from '@/mcp-server/tools/merged-ids.js';
import { optionalEnum, unwrapOptionalEnum } from '@/mcp-server/tools/optional-enum.js';
import { clampPageSize, pageSizeSchema } from '@/mcp-server/tools/page-size.js';
import { joinNotices } from '@/mcp-server/tools/record-page.js';
import { renderBudgetTrailer } from '@/mcp-server/tools/render-budget.js';
import {
  type WorksViewInput,
  worksOnlyFailure,
  worksView,
  worksViewParts,
} from '@/mcp-server/tools/works-view-input.js';
import { storedWikidataListNotice } from '@/services/openalex/filter-values.js';
import {
  type GroupByField,
  getOpenAlexService,
  groupByFieldName,
  isBooleanGroupBy,
  parseGroupBy,
  resolveGroupOrder,
  returnsEveryGroup,
} from '@/services/openalex/openalex-service.js';
import {
  CORPUS_VALUES,
  ENTITY_TYPES,
  type GroupMetric,
  RANK_STATS,
  type RankBy,
  type RankStat,
} from '@/services/openalex/types.js';

/** Disclosure for a works group_by over `authorships.countries` (see the handler). */
const COUNTRIES_CAP_NOTICE =
  'OpenAlex builds authorships.countries groups from only the first 100 authorships of each work, so a country that appears only past position 100 on a large collaboration is not counted. Group by authorships.institutions.country_code to count every authorship.';

/** Upstream cursors can wrap even after a short page; callers own the stopping decision. */
const KEY_ORDER_GUIDANCE =
  "OpenAlex can wrap a key-ordered walk to earlier groups. Stop when a page's first key repeats an earlier key, or when a page is short or empty.";

/** Disclosure for a `cursor` on a field OpenAlex serves whole (see `resolveGroupOrder`). */
const CURSOR_NOT_APPLIED_NOTICE =
  '`cursor` was not applied: OpenAlex returns every group of this group_by on one page, in count order, so there is no further page.';

/**
 * One aggregation group's own fields, built fresh for each nesting level of the output schema so
 * no schema instance is shared between levels.
 */
function groupFields() {
  return {
    key: z
      .string()
      .describe('Group key (OpenAlex ID or raw value), exactly as OpenAlex returns it.'),
    key_display_name: z
      .string()
      .nullable()
      .describe(
        'Human-readable group label as plain text, with HTML entities decoded and markup removed; null when OpenAlex supplies no label. Text output uses the group key when the label is null.',
      ),
    count: z.number().describe('Number of entities in this group.'),
    is_unknown: z
      .literal(true)
      .optional()
      .describe(
        'Present only on the group include_unknown adds for entities with no value; its key is an OpenAlex sentinel (-111, -111.0, "unknown", an ID ending in /unknown, or https://openalex.org/countries/UNKNOWN on country-code fields), not a measured value.',
      ),
    metric: z
      .object({
        name: z
          .string()
          .describe(
            "OpenAlex's key for the statistic: <stat>_<field>, dots as underscores (sum_cited_by_count, mean_fwci).",
          ),
        value: z
          .number()
          .nullable()
          .describe(
            "The statistic over this group's entities, as OpenAlex computes it. Under mean, min, and max it is null when none of them has a value for the field, and on every group of a field OpenAlex does not aggregate; a sum is 0 there, never null.",
          ),
      })
      .optional()
      .describe(
        'Present on every group, at every level, when rank_by is set: the statistic the groups are ranked by. Absent when OpenAlex returns no statistic for the group_by (a continent field, or works version or best_open_version), whose groups then come back in count order.',
      ),
  };
}

/** The deepest level a group_by reaches: OpenAlex nests at most three fields. */
const thirdLevelGroup = z
  .object(groupFields())
  .describe('A group of the third group_by field within its parent group.');

const secondLevelGroup = z
  .object({
    ...groupFields(),
    groups: z
      .array(thirdLevelGroup)
      .optional()
      .describe(
        'The third group_by field\'s groups within this group, count-descending (key-ascending under order "key", by the statistic under rank_by); present only when three fields are grouped, and empty when none of this group\'s entities has a value for that field.',
      ),
  })
  .describe('A group of the second group_by field within its parent group.');

export const analyzeTrendsTool = tool('openalex_analyze_trends', {
  description: `Aggregate OpenAlex entities into groups and count them. Use for trend analysis (group works by publication_year), distribution analysis (group by oa_status, type, country), and comparative analysis (group by institution or topic). Combine with filters to scope the analysis. Up to three comma-separated group_by fields nest, each group holding the next field's groups — a cross-tab such as works by year and type. Groups rank by count unless rank_by ranks them by the sum, mean, min, or max of a number field — a topic's institutions by total citations, funders by summed award amounts — returning that value on every group. Returns up to 200 groups per page at each level — use order "key" and cursor pagination for a single field with many distinct values. ${KEY_ORDER_GUIDANCE}`,
  sourceUrl:
    'https://github.com/cyanheads/openalex-mcp-server/blob/main/src/mcp-server/tools/definitions/analyze-trends.tool.ts',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  errors: [
    {
      reason: 'rank_by_with_order',
      code: JsonRpcErrorCode.ValidationError,
      when: '`rank_by` was provided together with `order`.',
      recovery:
        '`rank_by` orders the groups by its statistic, descending; remove `order`, or remove `rank_by` to order the groups by count or key.',
    },
    {
      reason: 'rank_by_with_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: '`rank_by` was provided together with `cursor`.',
      recovery:
        'A ranked aggregation is one top-N page with no continuation; remove `cursor`, or remove `rank_by` to walk the groups in key order.',
    },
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
        "This server's daily OpenAlex budget is spent and refills at midnight UTC — retrying before then will not succeed.",
      thrownBy: 'service',
    },
    {
      reason: 'upstream_plan_required',
      code: JsonRpcErrorCode.Forbidden,
      when: 'A filter is one OpenAlex serves only on a paid plan — created_date, updated_date, or a from_/to_ form of either (HTTP 403 "Plan upgrade required").',
      retryable: false,
      recovery:
        'Drop every filter on created_date, updated_date, or a from_/to_ form of either, then rerun; retrying unchanged will not succeed. To bound works by date, filter on publication_date, from_publication_date, or to_publication_date, which need no paid plan.',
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
      when: 'OpenAlex was unreachable or unusable — HTTP 503, a connection failure, a body that was empty, HTML, or unparseable JSON, a redirect that loops or points to a non-http(s) location, or a `rank_by` page on which some groups carry the statistic and others do not.',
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
        'Use `|` for OR within a filter value (e.g. "2020|2021"), or move a phrase that contains commas into a free-text search filter such as title.search or raw_affiliation_strings.search.',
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
      when: 'A country filter (a key ending in country_code, country_codes, or countries) holds a segment that cannot be a country code, such as a misspelled name, an unassigned number, "unknown", or two codes joined by a space ("DE US").',
      recovery:
        'Pass the country as an ISO 3166-1 alpha-2 code such as DE, US, or GB (an alpha-3 code, numeric code, or English name is converted), or null for records with no country.',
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
      when: 'OpenAlex rejected an invalid group_by or filter field name (HTTP 400).',
      recovery:
        'The upstream message names the rejected key and suggests close matches. Use openalex_describe_fields(entity_type, "group_by") to browse valid group_by fields, or openalex_describe_fields(entity_type, "filter") for filter fields.',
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
      reason: 'upstream_ungroupable_group_by',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'group_by targets a field OpenAlex cannot aggregate — a raw date, a decimal score, a *.search operator, a field such as display_name, doi, or referenced_works, or a concept key on authors, which OpenAlex reports as an invalid OpenAlex ID (HTTP 400).',
      recovery:
        'Group by a field OpenAlex can aggregate, such as publication_year, type, or oa_status — call openalex_describe_fields(entity_type, "group_by") for the full groupable set of this entity type.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_params_other',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex rejected the request (HTTP 400) for a reason other than an invalid field name.',
      recovery:
        'Read the upstream message in the error above and adjust the request — check filter operators, value formats, and the group_by field.',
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
        'Put at least three characters before the `*` in the filter value (micro*), or remove a `*` that is part of a name or title such as "A* search".',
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
    {
      reason: 'upstream_missing_group_by',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'OpenAlex answered with its plain list shape, carrying no aggregation for the requested group_by.',
      retryable: true,
      recovery:
        'Retry the request; if it repeats, confirm group_by names a field OpenAlex can aggregate with openalex_describe_fields(entity_type, "group_by").',
      thrownBy: 'service',
    },
    {
      reason: 'works_only_input',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An entity_type other than works set `corpus`, `include_pulled`, or `include_parts` — `false` included — which OpenAlex accepts on works only.',
      recovery:
        'Drop corpus, include_pulled, and include_parts, or aggregate works: only works have an expansion corpus, pulled works, and components.',
    },
  ],
  inputAliases: { filter: 'filters', entity: 'entity_type', limit: 'per_page' },
  input: z.object({
    entity_type: z.enum(ENTITY_TYPES).describe('Entity type to aggregate.'),
    group_by: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Field to group by, or up to three comma-separated fields that nest: "publication_year,type" groups works by year, then each year\'s works by type. Works examples: "publication_year", "type", "oa_status", "primary_topic.field.id", "authorships.institutions.country_code", "is_retracted". A native ":include_unknown" suffix enables include_unknown for the field it ends, even when the boolean is false; passing both adds the suffix once. OpenAlex refuses some fields in a multi-field group_by — boolean fields, continent fields, primary_topic.domain.id, primary_topic.field.id, primary_topic.subfield.id, and works version and best_open_version among them — and a fourth field, and a multi-field group_by takes no cursor. OpenAlex builds authorships.countries groups from only the first 100 authorships of each work; authorships.institutions.country_code counts every authorship. Authors: "last_known_institutions.country_code", "has_orcid". Sources: "type", "is_oa", "country_code". Awards: "start_year", "funder.id", "funding_type" — groups count awards; rank_by {"field": "amount_usd", "stat": "sum"} ranks them by summed amount_usd, which covers only the awards that carry an amount. Not all fields support group_by — call openalex_describe_fields(entity_type, "group_by") for the groupable set.',
      ),
    filters: filtersInput({ nativeString: false })
      .optional()
      .describe(
        'Filter record object, using the same value syntax as openalex_search_entities; native string input is unavailable here. Narrows the population before aggregation. On numeric fields, `>=N`, `<=N`, `a..b`, `a..`, and `..b` are inclusive ranges, sent as OpenAlex\'s hyphen ranges (`N-`, `-N`, `a-b`); a negative bound, a reversed range, or, on most numeric fields, a `!` before a comparison or an open range is rejected. Boolean values, non-negative numbers, nested objects (`{"authorships":{"author":{"id":"A1"}}}` reads as `authorships.author.id`), and a key wrapped in quotes are read as string values under dotted keys and disclosed in `notice`, except that a non-negative whole number at the top level is sent as its decimal text without a notice. null, arrays, empty objects, negative or exponent numbers, and two keys naming one field are rejected. Country fields take ISO 3166-1 alpha-2 codes ("DE") and `language` takes ISO 639-1 codes ("en"); alpha-3, numeric, ISO 639-2, and English-name forms are converted — a multi-word name is one value, so "South Korea|Japan" ORs two countries — and a value that cannot be a country code is rejected. A multi-word value on a field matched as whole text (display_name, awards.funder_display_name, geo.city, raw_affiliation_strings, locations.raw_type, and on awards funder_scheme and lead_investigator.affiliation.country) matches as one phrase ("National Science Foundation"; a comma, as in "University of California, Berkeley", is part of it, and double quotes of its own must be paired), "!" and "|" included, but cannot be ANDed with "+" in the same field. lead_investigator.affiliation.country holds each funder\'s own spelling and is never converted: OR the spellings ("United States|UNITED STATES|USA|US"). A value sent unquoted must have paired double quotes; balanced search phrases remain valid. A value mixing "|" with an AND operator — a "+", or a space on a field where words mean AND — is rejected, since OpenAlex drops every "|" alternative that ANDs more than one value; put the AND in a second key instead. For full-text within filters, use abstract.search, title.search, or default.search — there is no bare \'search\' filter key. Example: group works by year filtered to a specific topic.',
      ),
    corpus: optionalEnum(CORPUS_VALUES).describe(
      'Which works corpus to aggregate. Omitted, OpenAlex\'s default view applies: the curated core, leaving out the expansion corpus (a one-time layer of mostly dataset and single-repository records, `is_xpac`), pulled works, and components of other works. "core" is that default; "expansion" counts only expansion works; "all" counts core and expansion together. No value brings back pulled works — `include_pulled` does — and `include_parts` brings back components. Works only: another entity_type fails as works_only_input. A key-order `cursor` does not carry it: send the same value on every page.',
    ),
    include_pulled: z
      .boolean()
      .optional()
      .describe(
        "true counts pulled works — retracted, withdrawn, or removed — which OpenAlex's default view leaves out under every `corpus`; false keeps them out even where a filter or group_by would bring them back (`is_retracted`, `is_pulled`, `pull_notice_works`, or an ID filter such as `openalex` or `doi`). Omitted, the default view applies. Works only: another entity_type fails as works_only_input. A key-order `cursor` does not carry it: send the same value on every page.",
      ),
    include_parts: z
      .boolean()
      .optional()
      .describe(
        "true counts components of other works — a figure or data file with its own DOI, a book's front matter, single records of a data series — which OpenAlex's default view leaves out; false keeps them out even where a filter would bring them back (`has_parent_work`, `parent_works`, `lineage`, or an ID filter such as `openalex` or `doi`). Omitted, the default view applies. Works only: another entity_type fails as works_only_input. A key-order `cursor` does not carry it: send the same value on every page.",
      ),
    include_unknown: z
      .boolean()
      .default(false)
      .describe(
        'Add a group for entities with no value for the grouped field — on every field of a multi-field group_by. Hidden by default unless a group_by field has the native ":include_unknown" suffix, which enables this setting for that field alone, even when the boolean is false; passing both adds the suffix once. That group carries `is_unknown: true`; OpenAlex keys it -111 or -111.0 on numeric fields; "unknown" on text fields, under order "key", and on entity-ID fields such as institutions and topics; an ID ending in /unknown on other ID fields (https://openalex.org/languages/unknown); and https://openalex.org/countries/UNKNOWN, upper case, on country-code fields — a sentinel, not a measured value. The key is not a filter value: passing -111 as a filter matches a numeric range, not the entities with no value. Most boolean fields have no such group and count a missing value as false; others, such as works `mag_only` and `authorships.is_corresponding`, return one keyed "unknown".',
      ),
    per_page: pageSizeSchema(200)
      .default(200)
      .describe(
        'Maximum groups per page, at every level: a multi-field group_by returns up to per_page top-level groups and up to per_page under each, so two fields can return per_page² groups and three per_page³ — size it to the cross-tab you need, since a large three-field page can time out upstream. Default 200 (the upstream cap); positive integers above 200 clamp to 200 with a notice unless OPENALEX_CLAMP_PER_PAGE=false restores rejection. A real top-N knob in count order without a cursor (the default) and under rank_by, which serves no further page either — reduce to return only the highest-ranked groups. Fixed-bucket fields (continent fields, works version and best_open_version, and booleans) ignore per_page and return all buckets on one page, which notice discloses.',
      ),
    order: optionalEnum(['count', 'key']).describe(
      `Sort order for groups. Without a cursor, omit or pass "count" (default) to return the top-N groups by count descending — no further pages. Pass "key" to enumerate distinct values in key-ascending order with cursor pagination. With several group_by fields, either order applies at every level, and "key" orders every level by key on one page with no cursor and no continuation. Fixed-bucket fields (continent fields, works version and best_open_version, and booleans) keep count order even with "key": every bucket is already on one page, and no cursor continues it. On any other field, a supplied cursor selects key order even if order is omitted or "count". Omit order with rank_by, which orders groups by its statistic; the two together fail before any request. ${KEY_ORDER_GUIDANCE}`,
    ),
    rank_by: z
      .object({
        field: z
          .string()
          .trim()
          .min(1)
          .describe(
            'Number field of the grouped entities, as OpenAlex names it: "cited_by_count", "fwci" (works), "works_count" (authors, sources, institutions), "amount_usd" (awards).',
          ),
        stat: z
          .enum(RANK_STATS)
          .describe('Statistic of field over each group: sum, mean, min, or max.'),
      })
      .optional()
      .describe(
        "Rank groups by a statistic of a number field instead of by count, descending — sent as OpenAlex's sort=<field>.<stat>:desc, which applies at every level of a multi-field group_by. Every group at every level then carries metric: {name, value}, name being OpenAlex's key for the value (<stat>_<field>, dots as underscores: sum_cited_by_count). A ranked page has no continuation — it holds the top per_page groups at each level — so rank_by beside order or cursor fails before any request. mean and min let one entity decide a small group's value, so single-entity groups often lead. A group none of whose entities has a value gets null, which OpenAlex lists ahead of every value under mean and min (a mean of fwci by type leads with the types that have none) and after them under max; its sum is 0. Some fields OpenAlex does not aggregate at all — the summary_stats fields, and on works apc_paid.value_usd, citation_normalized_percentile.value, and cited_by_percentile_year.max, among others — and returns null on every group under mean, min, and max and 0 under sum; such a page comes back in key order (true, then false, on a boolean field), and the notice says it is not ranked. A continent group_by, or works version or best_open_version, gets no statistic at all, its groups in count order. OpenAlex refuses a field that is not numeric or not known, and any other statistic.",
      ),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Pagination cursor from a previous response. A supplied cursor selects key order even if order is omitted or "count". Pass the next_cursor from the previous response to advance, subject to the stop conditions below. Omit it on the first call — an empty string is rejected, since a supplied-but-blank cursor is a caller mistake rather than a request for the first page. A multi-field group_by takes no cursor, nor does a boolean field; OpenAlex refuses one. A cursor on a continent field or works version or best_open_version is not sent, and \`notice\` says so: every bucket is already on one page. A cursor does not carry \`corpus\`, \`include_pulled\`, or \`include_parts\`: send the values the first page used with every cursor. ${KEY_ORDER_GUIDANCE}`,
      ),
  }),
  output: z.object({
    meta: z
      .object({
        count: z.number().describe('Total entities matching the filters (before grouping).'),
        groups_count: z
          .number()
          .nullable()
          .describe(
            'Number of top-level groups returned on this page (equals groups.length); the nested groups of a multi-field group_by are not counted.',
          ),
        next_cursor: z
          .string()
          .nullable()
          .describe(
            `Upstream continuation cursor; null when OpenAlex supplies none. A non-null cursor does not guarantee unseen groups. ${KEY_ORDER_GUIDANCE}`,
          ),
        merged_ids: mergedIdsOutputSchema,
      })
      .describe('Aggregation metadata.'),
    groups: z
      .array(
        z
          .object({
            ...groupFields(),
            groups: z
              .array(secondLevelGroup)
              .optional()
              .describe(
                'The second group_by field\'s groups within this group, count-descending (key-ascending under order "key", by the statistic under rank_by); present only when several fields are grouped, and empty when none of this group\'s entities has a value for that field.',
              ),
          })
          .describe(
            'A single aggregation group with its key, display label, entity count, and rank_by statistic when ranked.',
          ),
      )
      .describe(
        "Aggregation groups with counts — the first group_by field's groups, each holding the next field's groups when several fields are grouped.",
      ),
  }),

  // Agent-facing context for the success path — the criteria as parsed, the entity
  // total, and recovery guidance for empty group results or truncation. Populated via
  // ctx.enrich(...) so it reaches structuredContent and content[] alike.
  enrichment: {
    echo: z
      .string()
      .describe(
        'Compact echo of the criteria (entity_type, group_by, filters, corpus, include_pulled, include_parts) and effective include_unknown, order, and rank_by settings — surfaces what was actually requested when no groups are returned.',
      ),
    totalCount: z
      .number()
      .describe('Total entities matching the filters before grouping (across all pages).'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance notice. Set when per_page was clamped (requested and applied sizes), when the filters record was normalized (booleans, numbers, nested objects, or quoted keys; it names the keys), when a Wikidata list too long to send in every stored spelling went out in the spellings given alone (it names the key), on every effective key-order call (upstream wrap warning and stopping conditions), on a key-ordered multi-field page (no further page exists, and groups past per_page at any level are not returned), when a first call returns no groups (recovery suggestions), when a cursor continuation returns none because the traversal is already finished, when a `cursor` was not applied because the group_by has no further page (continent fields, works version and best_open_version), when a count-order page is full or a nested level of a multi-field page holds per_page groups and more groups likely exist (truncation signal with narrowing advice), when a rank_by page is full or one of its nested levels holds per_page groups (the same signal, naming the metric: lower-ranked groups are not returned), when the statistic does not order a rank_by page (no group has a value, or every group ties — the page is in key order, or true then false on a boolean field) or leads it with groups that have no value, when a nested list of a rank_by page holds only such groups, when OpenAlex returned no statistic for the group_by (its groups are then in count order), when OpenAlex ignored per_page and returned all groups on a fixed-bucket field (naming both counts, with none omitted; such a field never carries a truncation signal), or when works are grouped by authorships.countries, which OpenAlex counts from only the first 100 authorships of each work. Absent otherwise.',
      ),
    budget: z
      .object({
        costUsd: z
          .number()
          .describe(
            'USD this call spent. Aggregation is priced far below paging the same entities, so a group_by is the cheap way to size a population before searching it.',
          ),
        remainingUsd: z.number().describe("USD left in today's OpenAlex budget after this call."),
        resetsInSeconds: z
          .number()
          .describe('Seconds until the daily budget refills (midnight UTC).'),
        prepaidRemainingUsd: z
          .number()
          .optional()
          .describe(
            'USD left in the prepaid balance — a separate pool OpenAlex draws on only after the daily allowance runs out, and which the daily reset does not refill. Add it to `remainingUsd` for the full spendable amount. Absent when the account holds no prepaid balance.',
          ),
      })
      .optional()
      .describe(
        'What this call cost against the OpenAlex daily budget and what is left of it — weigh `remainingUsd` against `costUsd` before enumerating every group with `order: "key"`. Absent when OpenAlex omitted the accounting headers.',
      ),
  },

  enrichmentTrailer: {
    echo: { label: 'Query' },
    totalCount: { label: 'Entity Total' },
    budget: { render: renderBudgetTrailer },
  },

  async handler(parsedInput, ctx) {
    const { filters: normalized, ...rest } = parsedInput;
    const input = {
      ...rest,
      order: unwrapOptionalEnum(rest.order, 'openalex_analyze_trends', 'order', ctx),
      corpus: unwrapOptionalEnum(rest.corpus, 'openalex_analyze_trends', 'corpus', ctx),
      filters: normalized?.value,
    };
    // A ranking orders the groups itself and comes back as one page, so neither an order nor a
    // cursor has anything left to select.
    if (input.rank_by && input.order !== undefined) {
      throw ctx.fail(
        'rank_by_with_order',
        '`rank_by` cannot be combined with `order` — rank_by orders the groups by its statistic.',
        { rank_by: input.rank_by, order: input.order },
      );
    }
    if (input.rank_by && input.cursor !== undefined) {
      throw ctx.fail(
        'rank_by_with_cursor',
        '`rank_by` cannot be combined with `cursor` — a ranked aggregation has no continuation.',
        { rank_by: input.rank_by, cursor: input.cursor },
      );
    }
    const filterRepairs = discloseFilterRepairs(normalized, 'openalex_analyze_trends', ctx);
    const worksOnly = worksOnlyFailure(input.entity_type, input, 'works');
    if (worksOnly) throw ctx.fail('works_only_input', worksOnly.message, worksOnly.data);
    const pageSize = clampPageSize(input.per_page, 200, 'openalex_analyze_trends', ctx);
    const service = getOpenAlexService();
    const result = await service.analyze(
      {
        entityType: input.entity_type,
        groupBy: input.group_by,
        filters: input.filters,
        ...worksView(input),
        includeUnknown: input.include_unknown,
        perPage: pageSize.applied,
        order: input.order,
        rankBy: input.rank_by,
        cursor: input.cursor,
      },
      ctx,
    );

    ctx.log.info('Trend analysis completed', {
      entityType: input.entity_type,
      groupBy: input.group_by,
      totalCount: result.meta.count,
      groupCount: result.groups.length,
    });

    // The service reads the same two decisions to build the request, so the echo and notices
    // report what was sent.
    const fields = parseGroupBy(input.group_by, input.include_unknown);
    const order = resolveGroupOrder(fields, {
      order: input.order,
      cursor: input.cursor,
      rankBy: input.rank_by,
    });
    const echo = buildAnalyzeEcho(input, {
      includeUnknown: fields.some((field) => field.includeUnknown),
      keyOrder: order.kind === 'key_walk' || order.kind === 'key_sort',
    });
    ctx.enrich({ echo, totalCount: result.meta.count });

    // `notice` is last-wins, so every sentence is collected and set once.
    const notices: string[] = [];
    if (pageSize.notice) notices.push(pageSize.notice);
    if (filterRepairs) notices.push(filterRepairs);
    const wikidataNotice = storedWikidataListNotice(input.filters);
    if (wikidataNotice) notices.push(wikidataNotice);

    // An empty page on a `cursor` continuation means the key-ascending traversal already
    // enumerated every group, so there is nothing left to remove or regroup. On a first call (`*`
    // opens a walk), or beside a cursor that was not sent, the same shape can still be an honest
    // zero — including the all-values-unknown case, where `count` is nonzero but every matched
    // entity is null for the grouped field.
    // A notice is authored Markdown, so the caller text the echo repeats is escaped in it.
    if (result.groups.length === 0) {
      const criteria = escapeMarkdown(echo);
      notices.push(
        input.cursor === undefined || input.cursor === '*' || order.kind === 'count'
          ? `No groups returned for ${criteria}. Try removing filters or grouping by a different field.`
          : `Pagination exhausted for ${criteria} — the previous page held the last group, so this one came back empty. Stop paging rather than removing filters or regrouping.`,
      );
    }
    switch (order.kind) {
      case 'key_walk':
        // A cursor selects key order regardless of `order`; upstream can wrap without suppressing it.
        notices.push(
          result.groups.length === 0
            ? KEY_ORDER_GUIDANCE
            : `Showing ${result.groups.length} groups in key-ascending order. ${KEY_ORDER_GUIDANCE}${result.meta.next_cursor ? ' Otherwise, pass the returned `next_cursor` to continue the traversal.' : ''}`,
        );
        break;
      case 'key_sort':
        if (result.groups.length > 0) {
          notices.push(
            `Showing ${result.groups.length} top-level groups in key-ascending order, every nested level key-ascending too. A multi-field group_by returns one page: no further page exists, and groups past per_page (${pageSize.applied}) at any level are not returned.`,
          );
        }
        break;
      case 'count': {
        // Count order beside a caller's cursor means the service did not send it.
        if (input.cursor !== undefined) notices.push(CURSOR_NOT_APPLIED_NOTICE);
        const truncation = countTruncationNotice(result.groups, pageSize.applied, fields);
        if (truncation) notices.push(truncation);
        break;
      }
      case 'rank': {
        // A group_by OpenAlex does not rank by comes back in count order, with no metric.
        if (result.groups[0] !== undefined && result.groups[0].metric === undefined) {
          notices.push(
            `OpenAlex returned no ${escapeMarkdown(order.metricName)} for this group_by, so the groups are not ranked by it: they come back in count order, with no metric.`,
          );
          const truncation = countTruncationNotice(result.groups, pageSize.applied, fields);
          if (truncation) notices.push(truncation);
          break;
        }
        const ranking = rankNotice(
          result.groups,
          pageSize.applied,
          order.metricName,
          order.stat,
          fields,
        );
        if (ranking) notices.push(ranking);
        break;
      }
      default:
        order satisfies never;
    }

    if (result.groups.length > pageSize.applied) {
      notices.push(
        `OpenAlex ignored per_page (${pageSize.applied}) for this group_by and returned all ${result.groups.length} groups, with none omitted.`,
      );
    }

    // OpenAlex aggregates authorships.countries from the first-100 window its list records carry,
    // so the counts undercount large collaborations with nothing upstream saying so; every other
    // authorships.* group_by counts all authorships. An empty page is included: a work whose first
    // 100 authorships carry no country contributes no group. It holds at any level of a
    // multi-field group_by.
    if (
      input.entity_type === 'works' &&
      fields.some(({ field }) => groupByFieldName(field) === 'authorships.countries')
    ) {
      notices.push(COUNTRIES_CAP_NOTICE);
    }

    const notice = joinNotices(notices);
    if (notice) ctx.enrich.notice(notice);

    return {
      meta: {
        count: result.meta.count,
        groups_count: result.groups.length,
        next_cursor: result.meta.next_cursor,
        ...(result.meta.merged_ids && { merged_ids: result.meta.merged_ids }),
      },
      groups: result.groups,
    };
  },

  format: (result) => {
    // Only a multi-field group_by gives a group a `groups` key, even an empty one.
    const nested = result.groups.some((g) => g.groups !== undefined);
    // A ranked page carries the metric on every group, so the first names it.
    const metricName = result.groups[0]?.metric?.name;
    const ranking = rankingHeading(metricName, unrankedBy(result.groups));
    const heading = `${result.meta.count} total entities across ${result.meta.groups_count ?? result.groups.length} ${nested ? 'top-level groups' : 'groups'} on this page${ranking}`;
    // Merged-away IDs the filters named read after the groups they were counted under.
    const merged = result.meta.merged_ids ? `\n\n${renderMergedIds(result.meta.merged_ids)}` : '';
    const footer = `${merged}${
      result.meta.next_cursor
        ? `\n\nUpstream next_cursor: \`${result.meta.next_cursor}\`. ${KEY_ORDER_GUIDANCE}`
        : ''
    }`;

    if (result.groups.length === 0) {
      return [
        {
          type: 'text',
          text: `No groups found. (count=${result.meta.count}, groups_count=${result.meta.groups_count ?? 0})${footer}`,
        },
      ];
    }

    const lines = nested
      ? renderGroupTree(result.groups, 0)
      : inRenderOrder(result.groups).map(renderGroupLine);
    return [
      {
        type: 'text',
        text: `${heading}:\n\n${lines.join('\n')}${footer}`,
      },
    ];
  },
});

/** A group as `format()` and the notices read it, at any level of the output tree. */
interface RenderGroup {
  count: number;
  groups?: readonly RenderGroup[] | undefined;
  is_unknown?: true | undefined;
  key: string;
  key_display_name: string | null;
  metric?: GroupMetric | undefined;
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
 * Statistics under which OpenAlex lists a group whose value is null ahead of every value. Under
 * `max` it lists such a group after every value, and a `sum` is 0 rather than null (live,
 * 2026-12-05).
 */
const NULLS_FIRST_STATS: ReadonlySet<RankStat> = new Set(['mean', 'min']);

/**
 * A sibling list the statistic does not order. Under mean, min, and max OpenAlex returns null for
 * a group none of whose entities has a value — for every group of a field it does not aggregate,
 * which a sum gives 0 — and serves tied groups in key order, so a list whose groups all carry one value (null, or one number across
 * two or more groups) comes back in key order. Undefined for a list the statistic orders, or one
 * whose groups carry no metric.
 */
function unrankedBy(groups: readonly RenderGroup[]): { value: number | null } | undefined {
  const value = groups[0]?.metric?.value;
  if (value === undefined || (value !== null && groups.length < 2)) return;
  return groups.every((g) => g.metric?.value === value) ? { value } : undefined;
}

/**
 * The heading's ranking clause: the statistic the groups are ranked by, or — when it does not
 * order them (`unrankedBy`) — that they are not ranked and why; the notice says what order they
 * are in. Empty for a page without `rank_by`.
 */
function rankingHeading(
  metricName: string | undefined,
  unranked: { value: number | null } | undefined,
): string {
  if (metricName === undefined) return '';
  const name = escapeMarkdown(metricName);
  if (unranked === undefined) return `, ranked by ${name}, descending`;
  return unranked.value === null
    ? `, not ranked (no group has a ${name} value)`
    : `, not ranked (every group has ${name} ${unranked.value})`;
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
 * under mean and min it can hold them ahead of groups that have a value. Undefined when nothing
 * needs saying.
 */
function rankNotice(
  groups: readonly RenderGroup[],
  perPage: number,
  metricName: string,
  stat: RankStat,
  fields: readonly GroupByField[],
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
    return joinNotices([
      `OpenAlex returned no ${name} value for any group on this page, so the groups are not ranked by it${trueFalse ? '' : ": they come back in OpenAlex's key order"}.`,
      nullsFirst && topFull
        ? `Under ${stat}, OpenAlex lists groups without a value ahead of every value, so groups that have one may follow past per_page (${perPage}). ${advice}`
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
        ? 'OpenAlex sums a field it does not aggregate as 0 on every group, so this 0 may not be a real total.'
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

const YEAR_OR_DATE_PATTERN = /^\d{4}(-\d{2}-\d{2})?$/;

function isTimeSeriesGrouping(groups: ReadonlyArray<{ key: string }>): boolean {
  return groups.length > 1 && groups.every((g) => YEAR_OR_DATE_PATTERN.test(g.key));
}

/**
 * Sibling groups in the order the text shows them. Time-series groupings are returned upstream
 * in count-desc — useful for "top N years" but jarring when reading a trend — so years render
 * ascending with the unknown bucket after the last period. A ranked list keeps upstream order,
 * since the ranking is what the caller asked for. structuredContent stays in upstream order.
 */
function inRenderOrder<T extends RenderGroup>(groups: readonly T[]): readonly T[] {
  if (groups.some((g) => g.metric !== undefined)) return groups;
  const known = groups.filter((g) => !g.is_unknown);
  return isTimeSeriesGrouping(known)
    ? [...known.sort((a, b) => a.key.localeCompare(b.key)), ...groups.filter((g) => g.is_unknown)]
    : groups;
}

/**
 * A multi-field page as nested bullets, two spaces deeper per level — indentation a Markdown
 * renderer keeps, where it drops the leading spaces of a paragraph line. A label, key, or metric
 * name that spans lines continues at its bullet's content column, so it stays inside that bullet.
 */
function renderGroupTree(groups: readonly RenderGroup[], depth: number): string[] {
  const indent = '  '.repeat(depth);
  return inRenderOrder(groups).flatMap((g) => [
    `${indent}- ${renderGroupLine(g).replaceAll('\n', `\n${indent}  `)}`,
    ...(g.groups ? renderGroupTree(g.groups, depth + 1) : []),
  ]);
}

/** One group's line: its label and count, then its rank_by statistic when the page is ranked. */
function renderGroupLine(g: RenderGroup): string {
  const metric = g.metric ? ` · ${escapeMarkdown(g.metric.name)} ${g.metric.value ?? 'null'}` : '';
  return `${renderGroupLabel(g)}: ${g.count}${metric}`;
}

/**
 * The label a group line opens with. The unknown bucket is named as such — its key is a
 * sentinel, and `-111.0: 48777` reads as a measured value. A label that begins the line, or a
 * bullet's content, is escaped for that position; the key is upstream's own and stays
 * byte-identical unless it carries Markdown syntax.
 */
function renderGroupLabel(g: RenderGroup): string {
  const key = escapeMarkdown(g.key);
  if (g.is_unknown) {
    const label =
      g.key_display_name === null ||
      g.key_display_name === g.key ||
      g.key_display_name.toLowerCase() === 'unknown'
        ? ''
        : `, label ${escapeMarkdown(g.key_display_name)}`;
    return `unknown (no value; key ${key}${label})`;
  }
  if (g.key_display_name === null) return escapeMarkdown(g.key, 'line-start');
  const display = escapeMarkdown(g.key_display_name, 'line-start');
  return g.key === g.key_display_name ? display : `${display} (${key})`;
}

/**
 * The request as one line: caller text is JSON-encoded, so a line break in it stays escaped.
 * Raw, as the `echo` field carries it; a notice repeating it escapes it for Markdown.
 */
function buildAnalyzeEcho(
  input: WorksViewInput & {
    entity_type: string;
    group_by: string;
    filters?: Record<string, string> | undefined;
    order?: 'count' | 'key' | undefined;
    rank_by?: RankBy | undefined;
  },
  effective: { includeUnknown: boolean; keyOrder: boolean },
): string {
  const parts = [`entity_type=${input.entity_type}`, `group_by=${JSON.stringify(input.group_by)}`];
  if (input.filters && Object.keys(input.filters).length > 0) {
    parts.push(`filters=${JSON.stringify(input.filters)}`);
  }
  parts.push(...worksViewParts(input).map((part) => part.rendered));
  if (effective.includeUnknown) parts.push('include_unknown=true');
  if (effective.keyOrder) parts.push('order=key');
  else if (input.order) parts.push('order=count');
  if (input.rank_by) parts.push(`rank_by=${JSON.stringify(input.rank_by)}`);
  return parts.join(' | ');
}
