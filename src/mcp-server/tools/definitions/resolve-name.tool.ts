/**
 * @fileoverview Tool for resolving a name or an identifier to an OpenAlex ID — names go to
 * autocomplete, identifiers to the deterministic by-ID lookup.
 * @module mcp-server/tools/definitions/resolve-name.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { codeSpan, escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { discloseFilterRepairs, filtersInput } from '@/mcp-server/tools/filters-input.js';
import { idMerge, mergedIdNotice } from '@/mcp-server/tools/merged-ids.js';
import { optionalEnum, unwrapOptionalEnum } from '@/mcp-server/tools/optional-enum.js';
import { joinNotices } from '@/mcp-server/tools/record-page.js';
import { renderBudgetTrailer } from '@/mcp-server/tools/render-budget.js';
import { droppedWildcardNotice } from '@/mcp-server/tools/search-texts.js';
import { arxivResolutionNotice } from '@/services/openalex/arxiv-id.js';
import {
  PUBLIC_COUNTRY_GROUPS,
  storedWikidataListNotice,
  unmatchedRorNotice,
} from '@/services/openalex/filter-values.js';
import { isShortName, matchedByAlias } from '@/services/openalex/name-search.js';
import {
  getOpenAlexService,
  type IdentifierResolution,
  inferIdentifier,
} from '@/services/openalex/openalex-service.js';
import {
  AUTOCOMPLETE_ENTITY_TYPES,
  type AutocompleteEntityType,
  type AutocompleteParams,
  type AutocompleteResult,
  type EntityType,
} from '@/services/openalex/types.js';

/** The singular noun for an entity type, as a record of it is named: `funders` → `funder`. */
function entityNoun(entityType: EntityType): string {
  return entityType.replace(/s$/, '');
}

function withArticle(noun: string): string {
  return `${/^[aeiou]/.test(noun) ? 'an' : 'a'} ${noun}`;
}

/** `a`, `a or b`, `a, b, or c`. */
function orList(words: string[]): string {
  return words.length < 3
    ? words.join(' or ')
    : `${words.slice(0, -1).join(', ')}, or ${words.at(-1)}`;
}

interface NameSearchInput {
  entity_type?: AutocompleteEntityType | undefined;
  filters?: Record<string, string> | undefined;
  query: string;
}

/**
 * The `openalex_search_entities` call that opens an award, as code spans fenced the way a
 * window's continuation call is.
 */
function openAwardCall(id: string): string {
  return `${codeSpan('openalex_search_entities')} ${codeSpan(JSON.stringify({ entity_type: 'awards', id }))}`;
}

function hasFilters(input: NameSearchInput): input is NameSearchInput & {
  filters: Record<string, string>;
} {
  return input.filters !== undefined && Object.keys(input.filters).length > 0;
}

/**
 * Caller text as a notice repeats it: JSON-encoded, the form the search tools echo it in, so a
 * quote or line break in it cannot leave the notice's line, then escaped, since a notice is
 * authored Markdown that the trailer quotes as written.
 */
function noticeText(value: string | Record<string, string>): string {
  return escapeMarkdown(JSON.stringify(value));
}

/**
 * Where a name search looked: ` among institutions with filters={…}`, or ` across all entity types`.
 * Empty for a short name with no entity_type, whose search covers only some of the types:
 * `secondLookupNotice()` follows with which.
 */
function nameSearchScope(input: NameSearchInput): string {
  if (input.entity_type === undefined) {
    return isShortName(input.query) ? '' : ' across all entity types';
  }
  const types = ` among ${input.entity_type}`;
  return hasFilters(input) ? `${types} with filters=${noticeText(input.filters)}` : types;
}

/**
 * What to try after a name search matched nothing. Filters come first when they applied, since
 * one may exclude the match; omitting entity_type is never offered alongside them, as filters
 * apply to a name search only with entity_type. With no entity_type, a typed search is the
 * suggestion: cross-type autocomplete misses names a one-type search finds. A short name is told
 * so by `secondLookupNotice()`, beside the types its search left out.
 */
function nameMissAdvice(input: NameSearchInput): string | undefined {
  if (hasFilters(input)) {
    return 'Loosen or drop filters first — they may exclude the match — then try a shorter name or alternate spelling.';
  }
  if (isShortName(input.query)) {
    return input.entity_type
      ? 'Try an alternate spelling or a longer form of the name, or omit entity_type, which searches a name this short among authors, institutions, countries, licenses, and sources.'
      : undefined;
  }
  return input.entity_type
    ? 'Try a shorter name, alternate spelling, or omit entity_type to search across all types.'
    : 'Try a shorter name or alternate spelling, or pass entity_type to search one type — a one-type search can find names the cross-type search misses.';
}

/**
 * What a name search's second request found or failed to, to follow what its matches mean. A short
 * name needs it on every outcome, since the types OpenAlex left out may hold what the caller
 * meant; a pulled check only when it failed, since the works it leaves unmarked read as sound.
 */
function secondLookupNotice({
  pulledCheckFailedReason,
  results,
  shortName,
}: AutocompleteResult): string | undefined {
  if (pulledCheckFailedReason !== undefined) {
    return `The works among these matches could not be checked for retracted, withdrawn, or removed ones (reason ${pulledCheckFailedReason}), so none is marked — pass a work's ID as \`query\` to check it.`;
  }
  if (shortName === undefined) return;
  const { failedReason, sourceMatches } = shortName;
  let lookup = 'only the top source match (with any other of the same name) was added';
  if (failedReason !== undefined) {
    lookup = `the source lookup run beside that search failed upstream (reason ${failedReason}), so a journal of this name may be missing`;
  } else if (sourceMatches === 0) {
    lookup = 'a source lookup found none with works';
  }
  const sources = failedReason === undefined && sourceMatches === 0 ? '' : 'sources, ';
  const longer = results.length === 0 ? ', or try a longer form of the name' : '';
  return `With no entity_type, OpenAlex searches a name of five characters or fewer only among authors, institutions, countries, and licenses, and ${lookup} — pass entity_type to search ${sources}works, topics, keywords, publishers, or funders${longer}.`;
}

/**
 * For a list led by a country, license, or other filter value that OpenAlex did not find by whole words of its name:
 * no entity matched, and the leading row need not be what the caller meant (`EU` is in the
 * description of ten countries, led by the United Kingdom).
 */
function aliasMatchNotice(query: string, [first]: AutocompleteResult['results']) {
  return first && matchedByAlias(first, query)
    ? `The first match, ${escapeMarkdown(first.display_name ?? first.id)}, is not named ${noticeText(query)}: OpenAlex found it by part of a word in its name, another name, or its description, so check that it is what you mean.`
    : undefined;
}

/**
 * A wildcard OpenAlex dropped from a `.search` filter of a name search. The name itself goes to
 * autocomplete, which is no stemmed search.
 */
function filterWildcardNotice(nameSearch: AutocompleteParams | undefined): string | undefined {
  if (nameSearch?.entityType === undefined) return;
  const { entityType, filters } = nameSearch;
  return droppedWildcardNotice({ entityType, filters });
}

/** An identifier scheme as a notice names it: `openalex` → `OpenAlex ID`, `doi` → `DOI`. */
function schemeLabel(scheme: string): string {
  switch (scheme) {
    case 'openalex':
      return 'OpenAlex ID';
    case 'arxiv':
      return 'arXiv ID';
    default:
      return scheme.toUpperCase();
  }
}

/**
 * The notice for an arXiv ID that resolved to no work (`missed` names that): the works its landing
 * page matched, the upstream failure that stopped that lookup, or the plain miss of both lookups.
 * The candidates are OpenAlex work IDs the service read as `W` and digits, so they need no escape.
 */
function arxivMissNotice(missed: string, miss: IdentifierResolution['arxivMiss']): string {
  if (miss === undefined) {
    return `${missed} — neither its 10.48550/arXiv DOI nor its arXiv landing page found one. Check it for a typo, or search for the work by title instead.`;
  }
  if ('candidates' in miss) {
    return `${missed} by its DOI, and ${miss.candidates.length} works hold an arXiv location at its landing page: ${miss.candidates.join(', ')} — pass one as \`query\` to resolve it.`;
  }
  return miss.fallbackFailedReason === 'upstream_budget_exhausted'
    ? `${missed} by its DOI, and the landing-page lookup that finds a work without that DOI was refused (reason upstream_budget_exhausted) — call again after the budget refills, which it does once a day.`
    : `${missed} by its DOI, and the landing-page lookup that finds a work without that DOI failed upstream (reason ${miss.fallbackFailedReason}) — call again to complete it.`;
}

/**
 * The notice for a bare OpenAlex ID that resolved nothing (`missed` names that), followed by
 * what its name search did: the matches it found, nothing, a failure upstream — or, with
 * `filters` and no entity_type, no name search at all.
 */
function idMissNotice(
  missed: string,
  nameFallback: IdentifierResolution['nameFallback'],
  matched: number,
  input: NameSearchInput,
): string | undefined {
  if (!nameFallback) {
    return `${missed}. It was not searched as a name: filters apply to a name search only with entity_type — pass entity_type to search one type by name with these filters, or drop filters to search by name without them.`;
  }
  if (nameFallback.failedReason !== undefined) {
    return `${missed}, and the name search it fell back to failed upstream (reason ${nameFallback.failedReason}) — call again to complete it.`;
  }
  return matched > 0
    ? `${missed}, so it was searched as a name${nameSearchScope(input)} instead.`
    : joinNotices([
        `${missed}, and as a name it matched nothing${nameSearchScope(input)}.`,
        nameMissAdvice(input),
      ]);
}

export const resolveNameTool = tool('openalex_resolve_name', {
  description:
    "Resolve a name or an identifier to an OpenAlex ID. ALWAYS use this before filtering by entity — names are ambiguous, IDs are not. A name returns up to 10 autocomplete matches with disambiguation hints; with no entity_type they can include a country, license, SDG, work type, or language, each naming in `filter_key` the works filter its ID goes in. A name of five characters or fewer with no entity_type is searched only among authors, institutions, countries, and licenses, with the top source match added after those 10: pass entity_type to find a short name of another entity type. A work OpenAlex marks pulled (retracted, withdrawn, or removed) carries `is_pulled: true`, found by name or identifier. An identifier — OpenAlex ID, DOI, ORCID, ROR, PMID, PMCID, ISSN, or arXiv ID, bare or in URL form — resolves directly to the record it addresses instead of running a name search. An arXiv ID resolves to its work under any entity_type, found by its arXiv landing page when OpenAlex holds no work under its arXiv DOI, one billed list request. Short names share the bare OpenAlex ID shape (keyword p53 reads as publisher ID P53), so a bare OpenAlex ID that resolves nothing is searched as a name next. Two identifiers can address more than one entity type: a ROR names an organization's institution, funder, and publisher records alike, so it returns each one that exists (institution first) unless entity_type picks one of those three; and a Crossref Funder Registry DOI (10.13039/…) resolves to the funder unless entity_type is works. An award ID (G…, bare or as an OpenAlex URL) is not looked up, since OpenAlex has no award autocomplete: it returns no matches and a notice naming the openalex_search_entities call that opens the award. Under entity_type, a bare G… is searched as a name of that type instead.",
  sourceUrl:
    'https://github.com/cyanheads/openalex-mcp-server/blob/main/src/mcp-server/tools/definitions/resolve-name.tool.ts',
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
      reason: 'filters_without_entity_type',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A name `query` passed `filters` without `entity_type`. Filter fields belong to one entity type, and a name search without one takes no filters.',
      recovery:
        'Add entity_type naming the type the filter fields belong to, or drop `filters` to search by name without them.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'OpenAlex throttled the autocomplete request for exceeding its per-second ceiling (HTTP 429).',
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
      when: 'OpenAlex denied access to autocomplete (HTTP 403).',
      recovery: 'Confirm the API key has access to autocomplete, then retry the request.',
      thrownBy: 'service',
    },
    {
      reason: 'id_dot_segment',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An identifier `query` holds a `.` or `..` path segment, written plainly or percent-encoded.',
      recovery:
        'Pass the identifier itself — an OpenAlex ID, DOI, ORCID, ROR, PMID, PMCID, ISSN, or arXiv ID — with no relative path segments, or pass a name to search for instead.',
      thrownBy: 'service',
    },
    {
      reason: 'comma_in_filter_value',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A `filters` value contains a comma, which collides with the OpenAlex filter separator, on a field that takes no phrase. Free-text search filters (any `.search` key, such as display_name.search) and fields matched as whole text (display_name, awards.funder_display_name, awards.funder_award_id, geo.city, geo.region, raw_affiliation_strings, block_key, parsed_longest_name, biblio fields, raw_type fields such as locations.raw_type) are exempt: a comma there is sent quoted, as part of the phrase.',
      recovery:
        'Use `|` for OR within a filter value (e.g. "2020|2021"), or move a free-text phrase containing commas into the `query` parameter.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_range_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A numeric `filters` value (works_count, cited_by_count, publication_year, and the other count, year, and score fields) holds a range OpenAlex cannot read: a negative bound, a reversed range (high bound first), a "!" before a comparison or an open range on most numeric fields, a bound that is not a plain decimal, or two comparisons ANDed in one value.',
      recovery:
        'Write the bound as a non-negative decimal number: >=N, <=N, >N, <N, a..b, a.., or ..b, low bound first. "!" negates an exact value or a closed range a..b on every numeric field.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_country_code',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A country filter (a key ending in country_code, country_codes, or countries) holds a segment that is neither a country code nor a collection ID, such as a misspelled name, an unassigned number, "unknown", or two codes joined by a space ("DE US").',
      recovery: `Pass the country as an ISO 3166-1 alpha-2 code such as DE, US, or GB (an alpha-3 code, numeric code, or English name is converted), or null for records with no country. A group of countries goes in as its collection ID: ${PUBLIC_COUNTRY_GROUPS}. Publishers country_codes and funders country_code take no collection ID.`,
      thrownBy: 'service',
    },
    {
      reason: 'mixed_and_or_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `filters` value puts "|" (OR) beside an AND operator — a "+", or a space on a field where words mean AND (on a country field a space is always part of a country name, and inside a language name it is part of the name). OpenAlex splits the value on "|" first and drops every alternative that ANDs more than one value, so no single value can carry both.',
      recovery:
        'Keep "|" and the AND operator in separate filter keys: OR the alternatives in this key and put the AND in a second key that reaches the same values — on works, {"authorships.institutions.country_code": "DE|FR", "institutions.country_code": "US"} matches (DE or FR) and US. The filters object holds each key once, so where no second key fits, run one call per alternative instead.',
      thrownBy: 'service',
    },
    {
      reason: 'quote_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `filters` value sent to OpenAlex double-quoted holds a double quote that would end it early. On a field matched as whole text, a value the server quotes can hold its own double quotes in pairs with no comma between them, but not in a "|" list. Any other value the server quotes for its comma, or that the caller wrapped in double quotes on any filter but a free-text search, can hold none.',
      recovery:
        'Remove the double quote from the value; a phrase is matched without quoting its own text. A stored value that holds double quotes itself is searched alone, not in a "|" list.',
      thrownBy: 'service',
    },
    {
      reason: 'doi_prefix_list_in_filter_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `filters` value on doi_starts_with joins prefixes with "|". OpenAlex compares each alternative of that list with the whole DOI, so none of the prefixes would match.',
      recovery:
        'Run one call per prefix. For a list of whole DOIs use the doi filter, which takes "|".',
      thrownBy: 'service',
    },
    {
      reason: 'too_many_wikidata_ids',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `filters` value on wikidata or ids.wikidata lists more than 25 Wikidata IDs, and not every one is a URL in a spelling OpenAlex stores. Funders and publishers store that URL in four spellings, so each ID takes four of the 100 "|" values OpenAlex reads. A longer list of URLs in those spellings goes out, each matching only records stored in the spelling given.',
      recovery: 'Split the list into calls of at most 25 IDs.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_params',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex rejected an invalid filter field name on the autocomplete query (HTTP 400).',
      recovery:
        'The upstream message names the rejected field and suggests close matches. Use openalex_describe_fields(entity_type, "filter") to browse valid filter fields, or drop `filters` entirely.',
      thrownBy: 'service',
    },
    {
      reason: 'collection_not_found',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A `filters` value names a collection ("col_…") that OpenAlex does not hold, or that is private to another account (HTTP 404).',
      recovery: `Copy the collection ID exactly, since its case counts; a private collection reads as missing unless this server's OpenAlex API key owns it. OpenAlex's public country groups: ${PUBLIC_COUNTRY_GROUPS}.`,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_id_value',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A `filters` entry expecting an entity ID received a value that is not an OpenAlex ID — usually a name (HTTP 400).',
      recovery:
        'Resolve that name to an OpenAlex ID first — run this tool without the ID-valued filter, take the `id` from a match, then re-run with the ID.',
      thrownBy: 'service',
    },
    {
      reason: 'query_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex autocomplete failed (HTTP 500) on a `query` longer than the 1,000 characters it accepts when entity_type is set.',
      retryable: false,
      recovery:
        'Shorten `query` to 1,000 characters or fewer — pass the name itself, not a citation or abstract — and call again with the shorter text.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_params_other',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex rejected the autocomplete request (HTTP 400) for a reason other than an invalid field name.',
      recovery:
        'Read the upstream message in the error above and adjust the request — trim the query, check filter value formats, and ensure entity_type is a supported value.',
      thrownBy: 'service',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused a request over the 8,190 bytes it reads (HTTP 400), whichever input carries the length. Bytes are counted after percent-encoding: a quote, a parenthesis, or a "|" takes three, and a letter outside ASCII six or more.',
      recovery:
        'Shorten `query`, or split the longest "|" list in `filters`, which holds at most 100 values, across several calls and merge the matches.',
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
      reason: 'upstream_validation_failed',
      code: JsonRpcErrorCode.ValidationError,
      when: 'OpenAlex rejected the autocomplete request as semantically invalid (HTTP 422).',
      recovery:
        'Read the upstream message for the specific field, then adjust the request to satisfy validation.',
      thrownBy: 'service',
    },
  ],
  inputAliases: { name: 'query', filter: 'filters', entity: 'entity_type' },
  input: z.object({
    entity_type: optionalEnum(AUTOCOMPLETE_ENTITY_TYPES).describe(
      'Entity type to search. Awards are not among them: OpenAlex has no award autocomplete, so search awards with openalex_search_entities. Omit to search across entity types when the type is unknown, except for a name of five characters or fewer (spaces count): OpenAlex then searches only authors, institutions, countries, and licenses, and the server adds the top source match alone, so name the type to find a short name of another one ("p53" under keywords). With an identifier `query` it narrows only an identifier that can address more than one type: a ROR to institutions, funders, or publishers (omit it to get every one of the three that exists), and a Funder Registry DOI (10.13039/…) to works instead of the funder. Every other identifier resolves as the type it belongs to, whatever this names — except under keywords, where a bare OpenAlex ID shape ("P53") is searched as a keyword name, since keyword IDs are slugs.',
    ),
    query: z
      .string()
      .min(1)
      .describe(
        'Name or partial name to resolve. Also accepts an identifier, bare or in URL form — OpenAlex ID ("W2741809807", "F4320332161", or an OpenAlex record-page or API URL such as "https://openalex.org/works/W2741809807"), DOI ("10.1038/nature12373", or a funder\'s Funder Registry DOI such as "10.13039/100000001"), ORCID ("0000-0002-1825-0097"), ROR ("https://ror.org/00hx57361"), PMID ("12345678" or "https://pubmed.ncbi.nlm.nih.gov/12345678"), PMCID ("PMC1234567" or a PubMed Central URL such as "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/"), ISSN ("1234-5678"), arXiv ID ("1706.03762", "hep-th/9901001", "arXiv:1706.03762", an arxiv.org /abs/ or /pdf/ URL, or its DOI "10.48550/arXiv.1706.03762"; a version suffix is dropped and named in `notice`, and the ID resolves to the work under any entity_type) — which resolves straight to the record it addresses, or for a ROR up to three (see entity_type), instead of running a name search. A bare OpenAlex ID that resolves nothing is then searched as a name — under entity_type when given, and not at all when filters come without entity_type — since short names share its shape ("P53" is a keyword); under entity_type keywords it is searched as a name from the start. A keyword URL ("https://openalex.org/keywords/groundwater") resolves the same way; a bare keyword slug reads as a name and runs a name search, which finds it too. An award ID ("G417894356", or "https://openalex.org/awards/G417894356") sends no request and names the openalex_search_entities call for it; with entity_type, a bare one is searched as a name of that type.',
      ),
    filters: filtersInput({ nativeString: false })
      .optional()
      .describe(
        'Narrow autocomplete results with a filter record object, using the openalex_search_entities filter keys and value syntax (`year` and `cited_works` read as `publication_year` and `cites` on works); native string input is unavailable here. On numeric fields, `>=N`, `<=N`, `a..b`, `a..`, and `..b` are inclusive ranges, sent as OpenAlex\'s hyphen ranges (`N-`, `-N`, `a-b`); a negative bound, a reversed range, or, on most numeric fields, a `!` before a comparison or an open range is rejected. Boolean values, non-negative numbers, nested objects (`{"authorships":{"author":{"id":"A1"}}}` reads as `authorships.author.id`), and a key wrapped in quotes are read as string values under dotted keys and disclosed in `notice`, except that a non-negative whole number at the top level is sent as its decimal text without a notice. null, arrays, empty objects, negative or exponent numbers, and two keys naming one field are rejected. Example: restrict to a specific country or publication year range. Country fields take ISO 3166-1 alpha-2 codes ({"country_code": "DE"} on institutions) and `language` takes ISO 639-1 codes ("en"); alpha-3, numeric, ISO 639-2, and English-name forms are converted — a multi-word name is one value, so "South Korea|Japan" ORs two countries — and a value that is neither a country code nor a collection ID is rejected. A collection ID matches any country in the collection, alone, negated, or in a "|" list ("col_LV29j8URoX" is the EU27, "col_WrLDEu2hj4" the OECD; the error for an unknown country lists the rest), except on publishers `country_codes` and funders `country_code`. A multi-word value on a field matched as whole text (display_name, geo.city, geo.region, awards.funder_display_name, locations.raw_type) matches as one phrase ({"geo.city": "New York"} on institutions; a comma, as in "University of California, Berkeley", is part of it, and double quotes of its own must be paired), "!" and "|" included, but cannot be ANDed with "+" in the same field. A value sent unquoted must have paired double quotes; balanced search phrases remain valid. A value mixing "|" with an AND operator — a "+", or a space on a field where words mean AND — is rejected, since OpenAlex drops every "|" alternative that ANDs more than one value; put the AND in a second key instead. Requires entity_type — filter fields belong to one entity type, so a name search without one takes none, and a name query passing filters without entity_type is rejected. Applies to name queries only — an identifier lookup returns the records it addresses regardless.',
      ),
  }),
  output: z.object({
    results: z
      .array(
        z
          .object({
            id: z.string().describe('OpenAlex ID.'),
            external_id: z
              .string()
              .nullable()
              .describe(
                'Canonical external ID (DOI, ORCID, ROR, ISSN); from a name search, also a Wikipedia URL (topics), a Wikidata URL (publishers), an ISO 3166-1 alpha-2 code (countries), or a UN metadata URL (SDGs). null when OpenAlex gives none, as on every license, work type, and language.',
              ),
            display_name: z
              .string()
              .nullable()
              .describe(
                'Human-readable name as plain text, with HTML entities decoded and markup removed. null only for an identifier lookup that landed on a record OpenAlex holds no title for (paratext works and other untitled entries) — use `id` to identify it.',
              ),
            entity_type: z
              .string()
              .describe(
                'Entity type — one of: work, author, source, institution, topic, keyword, publisher, funder. A name search with no entity_type can also return a country, license, sdg (UN Sustainable Development Goal), type (work type), or language: each is a value to filter works by, under its `filter_key`, not an entity openalex_search_entities opens by ID.',
              ),
            filter_key: z
              .string()
              .optional()
              .describe(
                'The works filter this row\'s `id` is a value of: pass {"<filter_key>": "<id>"} as `filters` under entity_type "works" in openalex_search_entities or openalex_analyze_trends, with the `id` as returned. Present only on a country, license, sdg, type, or language.',
              ),
            is_pulled: z
              .literal(true)
              .optional()
              .describe(
                'Present, as true, only on a work OpenAlex marks pulled: retracted, withdrawn, or removed. OpenAlex leaves such works out of its default searches and counts, which include_pulled on the other tools brings back. When a name search could not check its works, none carries this and `notice` says so.',
              ),
            cited_by_count: z
              .number()
              .describe('Citation count (direct for works, aggregate for others).'),
            works_count: z
              .number()
              .nullable()
              .describe('Associated works. null for works themselves.'),
            hint: z
              .string()
              .nullable()
              .describe(
                'Disambiguation context as plain text — last institution (authors), host organization (sources), place or country (institutions); author names (works) from a name search, publication year from an identifier lookup; from a name search, a description (topics, keywords, some funders, countries, licenses, SDGs, work types). null when OpenAlex gives none, as on every language.',
              ),
          })
          .describe(
            'A single autocomplete match with its ID, name, entity type, activity stats, and a disambiguation hint.',
          ),
      )
      .describe(
        'Matches. For a name, up to 10 autocomplete matches; a country, license, SDG, work type, or language that OpenAlex found by part of a word in its name, another name, or its description comes after the others. A name of five characters or fewer with no entity_type then gets the top source match and any other source of that name. For an identifier, the record it addresses — for a ROR, up to three, institution then funder then publisher — or none.',
      ),
  }),

  // Agent-facing success-path context — a notice when the query matched nothing so the
  // caller sees explicit guidance rather than a silent empty array, plus the OpenAlex budget
  // reading. This tool is the documented first step of most workflows, so its trailer is
  // where a caller learns what today's budget looks like before committing to a sweep.
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance notice. Set when nothing matched (echoes the query, and the filters when a name search applied them, and suggests corrections), when a bare OpenAlex ID resolved nothing and the query was searched as a name instead (names both outcomes, or why the name search did not run or finish), when the works a name search matched could not be checked for retracted, withdrawn, or removed ones (so none is marked), when a name of five characters or fewer was searched with no entity_type (names the types searched and whether a source was added), when the first match is a country, license, or other filter value found by part of a word in its name, another name, or its description, when OpenAlex dropped a wildcard from a longer stemmed works search (it names the word and the exact search that expands it), when bare RORs went out as given because the request had no room for their URLs (it names the key), when an identifier query was passed name-search parameters that do not apply to it, when an OpenAlex ID resolved to the record it was merged into (naming both IDs), when one of the lookups for a ROR failed upstream (names the entity type whose record may be missing), when the query is an award ID (names the openalex_search_entities call that opens it), when the filters record was normalized (booleans, numbers, nested objects, or quoted keys; it names the keys), when a Wikidata list too long to send in every stored spelling went out in the spellings given alone (it names the key), or for an arXiv ID whose version was dropped, that was found by its billed landing-page lookup, that matched several works by its landing page, or whose landing-page lookup failed. Caller text in it is JSON-encoded and Markdown-escaped, the same string on both surfaces. Absent otherwise.',
      ),
    budget: z
      .object({
        costUsd: z
          .number()
          .describe(
            'USD this call spent. OpenAlex bills no name search and no identifier lookup, so this is 0 but for an arXiv ID whose arXiv DOI OpenAlex does not hold: finding it by its landing page bills one list request, match or not.',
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
        'What this call cost against the OpenAlex daily budget and what is left of it. Read `remainingUsd` here to size the search or traversal this resolution feeds. Absent when OpenAlex omitted the accounting headers.',
      ),
  },

  enrichmentTrailer: {
    budget: { render: renderBudgetTrailer },
  },

  async handler(parsedInput, ctx) {
    const { filters: normalized, ...rest } = parsedInput;
    const entity_type = unwrapOptionalEnum(
      rest.entity_type,
      'openalex_resolve_name',
      'entity_type',
      ctx,
    );
    const input = { ...rest, entity_type, filters: normalized?.value };
    const filterRepairs = discloseFilterRepairs(normalized, 'openalex_resolve_name', ctx);
    /** `notice` is last-wins, so each path sets it once, the filters normalization first. */
    const setNotice = (notice?: string) => {
      const joined = joinNotices([filterRepairs, notice]);
      if (joined) ctx.enrich.notice(joined);
    };
    const service = getOpenAlexService();
    // An identifier addresses its own record, so it goes to the deterministic by-ID lookup.
    // Autocomplete only ever matched identifiers by accident — it indexes the external-ID URL,
    // so the bare forms and several native OpenAlex IDs miss.
    const identifier = inferIdentifier(input.query, input.entity_type);
    // Filter fields belong to one entity type, so a name search takes filters only with
    // entity_type: filters without one leave no name search to run.
    const nameSearch: AutocompleteParams | undefined =
      input.entity_type !== undefined
        ? { entityType: input.entity_type, query: input.query, filters: input.filters }
        : hasFilters(input)
          ? undefined
          : { entityType: input.entity_type, query: input.query };
    const query = noticeText(input.query);

    // Awards have no autocomplete, and an award record carries none of the activity stats a
    // match reports, so an award ID is never looked up here. A bare one under entity_type is
    // read as a name of that type instead, which short names share ("G3" is a journal).
    const awardId = identifier?.entityTypes.includes('awards') ? identifier.id : undefined;
    if (awardId !== undefined && !(identifier?.mayBeName && input.entity_type)) {
      ctx.log.info('Name resolved', {
        query: input.query,
        entityType: 'awards',
        resolvedVia: 'none',
        matchCount: 0,
      });
      setNotice(
        `${query} is an OpenAlex award ID; this tool resolves no awards — OpenAlex has no award autocomplete — so nothing was looked up. Open the award with ${openAwardCall(awardId)}; to find an award by title or grant number instead, call it with entity_type "awards" and a \`query\` or the \`funder_award_id\` filter, narrowed by \`funder.id\`.`,
      );
      return { results: [] };
    }

    if (!identifier || awardId !== undefined) {
      // Cross-entity autocomplete rejects `filter` outright, so this pair can only fail upstream.
      if (!nameSearch) {
        throw ctx.fail(
          'filters_without_entity_type',
          '`filters` applies to a name search only with entity_type — filter fields belong to one entity type, and a search without one takes none.',
        );
      }
      const result = await service.autocomplete(nameSearch, ctx);
      ctx.log.info('Name resolved', {
        query: input.query,
        entityType: input.entity_type ?? 'all',
        resolvedVia: 'autocomplete',
        matchCount: result.results.length,
      });
      const filterNotice = joinNotices([
        storedWikidataListNotice(nameSearch.filters),
        unmatchedRorNotice(result.unmatchedRorKeys),
        filterWildcardNotice(nameSearch),
      ]);
      const miss: (string | undefined)[] = [];
      if (result.results.length === 0) {
        miss.push(`No matches for ${query}${nameSearchScope(input)}.`);
        // An award ID without entity_type is not searched as a name, so it is not told to omit it.
        if (awardId === undefined || hasFilters(input)) miss.push(nameMissAdvice(input));
        if (awardId !== undefined) {
          miss.push(
            `${query} is also shaped like an OpenAlex award ID — open the award with ${openAwardCall(awardId)}.`,
          );
        }
      }
      setNotice(
        joinNotices([
          filterNotice,
          ...miss,
          aliasMatchNotice(input.query, result.results),
          secondLookupNotice(result),
        ]),
      );
      return { results: result.results };
    }

    // A bare OpenAlex ID shape is also a short name's, so one that resolves nothing is searched
    // as a name next — unless filters came without entity_type, which no name search takes.
    const found = await service.resolveIdentifier(
      identifier,
      ctx,
      identifier.mayBeName === true ? nameSearch : undefined,
      input.query,
    );
    const { arxiv, arxivMiss, results, failedEntityTypes, nameFallback, unmatchedRorKeys } = found;
    ctx.log.info('Name resolved', {
      query: input.query,
      entityType: identifier.entityTypes.join(','),
      resolvedVia: nameFallback ? 'autocomplete' : identifier.scheme,
      matchCount: results.length,
    });

    const scheme = schemeLabel(identifier.scheme);
    const nouns = identifier.entityTypes.map(entityNoun);
    const missed = `No ${orList(nouns)} in OpenAlex for ${scheme} ${query}`;

    // A bare ID that missed was read as a name next, so its notice covers both readings.
    if (identifier.mayBeName && (nameFallback || results.length === 0)) {
      setNotice(
        joinNotices([
          nameFallback && storedWikidataListNotice(nameSearch?.filters),
          unmatchedRorNotice(unmatchedRorKeys),
          nameFallback && filterWildcardNotice(nameSearch),
          idMissNotice(missed, nameFallback, results.length, input),
          aliasMatchNotice(input.query, results),
          secondLookupNotice(found),
        ]),
      );
      return { results };
    }

    const notices: string[] = [];

    const ignored: string[] = [];
    if (input.entity_type && !identifier.entityTypes.includes(input.entity_type)) {
      ignored.push(`entity_type="${input.entity_type}"`);
    }
    if (hasFilters(input)) ignored.push('filters');
    if (ignored.length > 0) {
      const addressed = nouns.length === 1 ? `one ${nouns[0]}` : orList(nouns.map(withArticle));
      notices.push(
        `Resolved ${query} by ${scheme} — it identifies ${addressed} directly, so ${ignored.join(' and ')} did not apply.`,
      );
    }

    const arxivNotice = arxiv && arxivResolutionNotice(arxiv);
    if (arxivNotice) notices.push(arxivNotice);

    // OpenAlex answers a merged-away ID with the surviving record and says nothing of it.
    const [record] = results;
    const merge = record && idMerge(input.query, record.id);
    if (merge) notices.push(mergedIdNotice(merge));

    if (results.length === 0) {
      if (identifier.scheme === 'arxiv') {
        notices.push(arxivMissNotice(missed, arxivMiss));
      } else if (identifier.scheme === 'ror' && input.entity_type && nouns.length === 1) {
        notices.push(
          `${missed} under entity_type="${input.entity_type}". One ROR can name an institution, a funder, and a publisher — omit entity_type to look up all three.`,
        );
      } else {
        notices.push(
          `${missed}. An identifier either resolves or does not — check it for a typo, or search for the entity by name instead.`,
        );
        if (identifier.scheme === 'doi' && identifier.entityTypes[0] === 'funders') {
          notices.push(
            'Some works carry a Funder Registry DOI too — pass entity_type="works" to look it up as a work.',
          );
        }
      }
    }

    if (failedEntityTypes) {
      const failed = failedEntityTypes.map(entityNoun);
      const lookups = failed.length === 1 ? 'lookup' : 'lookups';
      notices.push(
        `The ${failed.join(' and ')} ${lookups} failed upstream, so any ${orList(failed)} record for ${scheme} ${query} is missing from these results — call again to complete them.`,
      );
    }

    setNotice(joinNotices(notices));
    return { results };
  },

  format: (result) => {
    if (result.results.length === 0) {
      return [{ type: 'text', text: 'No matches found.' }];
    }
    const lines: string[] = [];
    for (const r of result.results) {
      // Untrimmed: edge whitespace escapes to references, which `**` still opens and closes beside.
      const name = r.display_name === null ? '(untitled)' : escapeMarkdown(r.display_name);
      const pulled = r.is_pulled ? ' — is_pulled: true (retracted, withdrawn, or removed)' : '';
      lines.push(`**${name}** (${escapeMarkdown(r.entity_type)})${pulled}`);
      const details: string[] = [escapeMarkdown(r.id, 'line-start')];
      if (r.filter_key) details.push(`works filter ${codeSpan(r.filter_key)}`);
      if (r.external_id) details.push(escapeMarkdown(r.external_id));
      details.push(`${r.cited_by_count} citations`);
      if (r.works_count !== null) details.push(`${r.works_count} works`);
      if (r.hint) details.push(escapeMarkdown(r.hint));
      lines.push(details.join(' | '));
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n').trimEnd() }];
  },
});
