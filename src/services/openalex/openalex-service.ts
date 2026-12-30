/**
 * @fileoverview OpenAlex API client service. Handles all communication with the OpenAlex REST API.
 * @module services/openalex/openalex-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  invalidParams,
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';

import {
  ARXIV_SOURCE_ID,
  type ArxivId,
  arxivDoi,
  arxivLandingPageUrls,
  parseArxivId,
} from './arxiv-id.js';
import { AUTHOR_LIST_FIELD, UPSTREAM_FIELD_CATALOG } from './field-catalog.js';
import {
  type BareRorKeys,
  isFreeTextSearchKey,
  quoteCallerText,
  quotedCommaValue,
  trimmedWholeText,
  unmatchedRorKeys,
  upstreamFilterValue,
} from './filter-values.js';
import {
  carriesStatistic,
  groupByParam,
  normalizeGroup,
  parseGroupBy,
  resolveGroupOrder,
} from './group-by.js';
import { analyzeWithMeasures, usesQueryObject } from './grouped-measures.js';
import { isBareRor, readIdentifierUrl } from './identifier-url.js';
import {
  type AutocompleteRow,
  bestSourceMatches,
  crossTypeMatches,
  isShortName,
  typedMatches,
} from './name-search.js';
import { countdown, OpenAlexClient, type RequestOptions } from './openalex-client.js';
import { normalizeProviderText, normalizeProviderValue } from './provider-text.js';
import { type QueryObject, runQueryObject, translateToQueryObject } from './query-object.js';
import { checkReferences, type ReferenceCheck } from './reference-check.js';
import { BUDGET_EXHAUSTED_REASON, NORMALIZED_THROW_BY_CODE } from './request-errors.js';
import {
  type AnalyzeParams,
  type AnalyzeResult,
  type ArxivResolution,
  type AutocompleteEntityType,
  type AutocompleteParams,
  type AutocompleteRecord,
  type AutocompleteResult,
  DEFAULT_SELECT,
  ENTITY_TYPES,
  type EntityRecord,
  type EntityType,
  type FilterFit,
  isEntityType,
  isRecord,
  type MergedId,
  OPENALEX_ID_PREFIX,
  OPENALEX_WORK_URL,
  type SearchParams,
  type SearchResult,
  type WorksView,
} from './types.js';
import {
  type ReferenceList,
  readReferenceList,
  readReviews,
  type WorkLinksRequestOptions,
  type WorkReviews,
} from './work-links.js';

/** One upstream filter clause: the canonical key and the value it constrains. */
type FilterClause = [key: string, value: string];

/**
 * Build an OpenAlex filter string from ordered key-value clauses.
 * Input: [["cited_by_count", ">100"], ["is_oa", "true"]]
 * Output: "cited_by_count:>100,is_oa:true"
 *
 * Clauses, not a record: OpenAlex ANDs a repeated key (`publication_year:2020,publication_year:2024`
 * matches works in both years, which is nothing), and two caller filters can resolve to one
 * canonical key. A record would hold only the last of them.
 *
 * Comma handling (commas collide with OpenAlex's filter clause separator):
 * - Free-text search keys (`title.search`, `abstract.search.exact`, `semantic.search`, …) and
 *   keys matched as whole text (`raw_affiliation_strings`, `display_name`, `geo.city`, …), and an
 *   award's lead-investigator name keys: the value goes out double-quoted as `quotedCommaValue()`
 *   writes it, so the comma stays part of the phrase. The quoted value is sent as written, `+`
 *   included.
 * - All other keys: throw a pre-flight validation error — OpenAlex OR-lists use `|`, not commas.
 *
 * Every other value goes out as `upstreamFilterValue()` writes it: country and `language` values
 * converted to the codes OpenAlex stores (a country segment that cannot be a code throws
 * `invalid_country_code`), an ORCID, ROR, DOI, PubMed, or Wikidata URL in the spelling its key
 * matches, a bare ROR as its URL except on the keys `bareRors` names, a multi-word value on a key
 * matched as whole text (`geo.city`, `awards.funder_display_name`, …) double-quoted so OpenAlex
 * reads it as one phrase, and the AND operator — a `+`, or a space on a key where words mean AND —
 * sent as the AND it spells. A value
 * that puts that operator beside a `|` throws `mixed_and_or_in_filter_value`, since OpenAlex drops
 * every `|` alternative that ANDs more than one value; a value sent double-quoted that carries a
 * `"` of its own OpenAlex would end it at throws `quote_in_filter_value`. A value left unquoted
 * with an unmatched `"` throws `unmatched_quote_in_filter_value`. A `doi_starts_with` list of
 * prefixes, which matches nothing, throws `doi_prefix_list_in_filter_value`, and more Wikidata IDs
 * than one value holds in every stored spelling throw `too_many_wikidata_ids`. On a numeric key,
 * `>=N`, `<=N`, and `a..b` go out as OpenAlex's hyphen ranges, and a range it cannot read (a
 * negative bound, a reversed range, a negated comparison or open range where the key takes none)
 * throws `invalid_range_in_filter_value`. Every throw runs before any request.
 *
 * Exported for the timing suite, which runs it on caller-sized keys and values.
 */
export function buildFilterString(filters: FilterClause[], bareRors: BareRorKeys = 'none'): string {
  return filters
    .map(([key, value]) => {
      if (value.includes(',')) {
        const phrase = quotedCommaValue(key, value);
        if (phrase !== undefined) return `${key}:${phrase}`;
        throw invalidParams(
          `Filter ${quoteCallerText(key)} value contains a comma, which OpenAlex reads as a filter separator. Use \`|\` for OR (e.g. \`2020|2021\`); a free-text search filter (such as \`title.search\` or \`abstract.search.exact\`) or a field matched as whole text (such as \`raw_affiliation_strings\` or \`display_name\`) takes a phrase that holds a comma.`,
          { reason: 'comma_in_filter_value', filterKey: key },
        );
      }
      return `${key}:${upstreamFilterValue(key, value, bareRors)}`;
    })
    .join(',');
}

/**
 * The start of an OpenAlex URL — `openalex.org`, `www.openalex.org`, or `api.openalex.org`, with
 * an `http(s)://` scheme or none — gating the `URL` parse in `parseOpenAlexUrl()`. The lookahead
 * anchors the host on the right, so a look-alike that only starts with it (`openalex.org.example`,
 * `openalex.org:8443`) is never parsed, and the scheme anchors it on the left.
 */
const OPENALEX_URL_START = /^(?:https?:\/\/)?(?:www\.|api\.)?openalex\.org(?=[/?#]|$)/i;

/** A native OpenAlex ID — one letter, then digits (`W2741809807`, the legacy venue `V137773608`). */
const NATIVE_ID_PATTERN = /^[a-z]\d+$/i;

/** What an OpenAlex URL addresses: a native ID, or a keyword by its slug. */
interface OpenAlexUrlId {
  id: string;
  kind: 'native' | 'keyword';
}

/**
 * Read the one ID an OpenAlex URL carries — a record page (`https://openalex.org/works/W…`), an
 * API URL (`https://api.openalex.org/works/W…`), the short form (`https://openalex.org/W…`), or
 * a keyword's `…/keywords/<slug>` — over `http://`, `https://`, or no scheme, ignoring a trailing
 * `/`, the query string, and the fragment. The path must be `/<ID>` or `/<entity type>/<ID>`, a
 * slug under `/keywords/`; anything else returns undefined and is left as the caller wrote it.
 *
 * Keywords are the one entity type OpenAlex addresses by slug, so their URL is the only spelling
 * that identifies a keyword — and the entity-type segment has to go either way, since the request
 * path supplies it again. A native ID's letter is upper-cased: OpenAlex IDs are upper-case, and
 * the URL already says the value is one. A value with whitespace inside is refused before the
 * parse, which would otherwise drop tabs and line breaks and join the pieces into an ID.
 */
function parseOpenAlexUrl(value: string): OpenAlexUrlId | undefined {
  if (!OPENALEX_URL_START.test(value) || /\s/.test(value)) return;
  const { pathname } = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
  const path = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const [first = '', second, ...rest] = path.split('/').slice(1);
  if (rest.length > 0) return;
  if (second === undefined) {
    return NATIVE_ID_PATTERN.test(first) ? nativeId(first) : undefined;
  }
  const entityType = first.toLowerCase();
  if (!isEntityType(entityType)) return;
  if (entityType === 'keywords') return second ? { id: second, kind: 'keyword' } : undefined;
  return NATIVE_ID_PATTERN.test(second) ? nativeId(second) : undefined;
}

function nativeId(id: string): OpenAlexUrlId {
  return { id: `${id.charAt(0).toUpperCase()}${id.slice(1)}`, kind: 'native' };
}

/**
 * Prefix `normalizeId()` emits → the entity types an identifier of that scheme can address, in
 * the order `inferIdentifier()` looks them up. Most schemes belong to one type. A ROR names an
 * organization, and OpenAlex keeps an organization's institution, funder, and publisher records
 * apart under the same ROR — NSF's `021nxhr62` is all three — so a ROR can address any of them.
 */
const ENTITY_TYPES_BY_ID_PREFIX: Record<string, readonly EntityType[]> = {
  doi: ['works'],
  issn: ['sources'],
  orcid: ['authors'],
  pmcid: ['works'],
  pmid: ['works'],
  ror: ['institutions', 'funders', 'publishers'],
};

/**
 * The Crossref Funder Registry's DOI prefix, which every DOI OpenAlex holds for a funder carries. A
 * few thousand works carry one too, by mis-attribution, so a funder DOI still reaches a work when
 * the caller asks for works. Any other DOI is a work's, which is why `ENTITY_TYPES_BY_ID_PREFIX`
 * lists no funder under `doi`.
 */
const FUNDER_REGISTRY_DOI_PREFIX = '10.13039/';

/**
 * Detect ID format and return the API path segment. A DOI, ORCID, ROR, PubMed, or PubMed Central
 * URL is read in any spelling `readIdentifierUrl()` reads: `http://`, `https://`, or no scheme,
 * with or without `www.`, in any case.
 * "10.1038/nature12373" → "doi:10.1038/nature12373"
 * "https://doi.org/10.1038/nature12373" → "doi:10.1038/nature12373"
 * "http://dx.doi.org/10.1038/nature12373" → "doi:10.1038/nature12373"
 * "0000-0002-1825-0097" → "orcid:0000-0002-1825-0097"
 * "http://orcid.org/0000-0002-1825-0097" → "orcid:https://orcid.org/0000-0002-1825-0097"
 * "https://ror.org/00hx57361/" → "ror:https://ror.org/00hx57361"
 * "013meh722" → "ror:013meh722"
 * "PMC1234567" → "pmcid:PMC1234567"
 * "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/?report=reader" → "pmcid:PMC1234567"
 * "https://www.ncbi.nlm.nih.gov/pmc/articles/1234567" → "pmcid:PMC1234567"
 * "https://pubmed.ncbi.nlm.nih.gov/21491125/#abstract" → "pmid:21491125"
 * "https://www.ncbi.nlm.nih.gov/pubmed/21491125" → "pmid:21491125"
 * "PMID:21491125" → "pmid:21491125"
 * "https://openalex.org/works/W2741809807" → "W2741809807"
 * "https://api.openalex.org/keywords/groundwater" → "groundwater"
 * "W2741809807" → "W2741809807"
 */
export function normalizeId(id: string): string {
  const trimmed = id.trim();

  // OpenAlex URL → the bare ID or keyword slug it carries (see parseOpenAlexUrl)
  const openAlexId = parseOpenAlexUrl(trimmed);
  if (openAlexId) {
    return openAlexId.id;
  }

  // DOI, PubMed, or PubMed Central URL → the bare form the branches below emit. ORCID or ROR URL →
  // its canonical URL, which upstream accepts after the scheme prefix.
  const link = readIdentifierUrl(trimmed);
  if (link) {
    const value = link.scheme === 'orcid' || link.scheme === 'ror' ? link.url : link.id;
    return `${link.scheme}:${value}`;
  }

  // DOI pattern (10.xxxx/...)
  if (/^10\.\d{4,}\//.test(trimmed)) {
    return `doi:${trimmed}`;
  }

  // Bare ROR, read before the PMID below, whose digits its leading zero rules out (`isBareRor()`)
  if (isBareRor(trimmed)) {
    return `ror:${trimmed}`;
  }

  // ORCID pattern (0000-0000-0000-0000)
  if (/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/i.test(trimmed)) {
    return `orcid:${trimmed}`;
  }

  // ISSN pattern (0000-0000)
  if (/^\d{4}-\d{3}[\dX]$/i.test(trimmed)) {
    return `issn:${trimmed}`;
  }

  // PMCID
  if (/^PMC\d+$/i.test(trimmed)) {
    return `pmcid:${trimmed}`;
  }

  // Pure numeric → PMID
  if (/^\d{5,}$/.test(trimmed)) {
    return `pmid:${trimmed}`;
  }

  // Already prefixed — OpenAlex's bare external-ID schemes are case-sensitive, so a caller's
  // `PMID:`/`DOI:` spelling 404s. Fold a recognized scheme to lower case and leave the value
  // exactly as given: DOIs and ORCIDs carry meaningful casing that is the caller's to set.
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    const scheme = trimmed.slice(0, colon).toLowerCase();
    if (Object.hasOwn(ENTITY_TYPES_BY_ID_PREFIX, scheme)) {
      return `${scheme}${trimmed.slice(colon)}`;
    }
  }

  // OpenAlex ID or an unrecognized prefix — pass through
  return trimmed;
}

/** Native OpenAlex ID letter → entity type. */
const ENTITY_TYPE_BY_ID_LETTER: Record<string, EntityType> = {
  A: 'authors',
  F: 'funders',
  G: 'awards',
  I: 'institutions',
  P: 'publishers',
  S: 'sources',
  T: 'topics',
  W: 'works',
};

/**
 * Native OpenAlex IDs this server can route, matched case-insensitively (OpenAlex answers a
 * lower-case ID as it does the upper-case one). Two letters `OPENALEX_ID_VALUE_PATTERN` accepts as
 * *filter values* are deliberately absent here. `C` (the deprecated Concepts entity) is not in
 * `ENTITY_TYPES`, so there is no endpoint to fetch one from. `K` is in `ENTITY_TYPES`, but
 * OpenAlex identifies keywords by slug and emits no numeric K-prefixed IDs, so routing that shape
 * addressed nothing — a keyword URL is the keyword identifier. Both fall through to autocomplete
 * rather than being routed to a path that would 404.
 */
const ROUTABLE_OPENALEX_ID = /^([AFGIPSTW])\d+$/i;

/**
 * A native ID whose letter names the entity type that holds it — every routable letter plus `C`,
 * a concept ID, which names a type this server does not serve. Read case-insensitively: OpenAlex
 * answers a lower-case ID as it does the upper-case one. `V` (a legacy venue ID that still
 * resolves under `/sources/`) and `K` are absent, so `search()` checks neither.
 */
const LETTERED_OPENALEX_ID = /^([ACFGIPSTW])\d+$/i;

/**
 * Refuse a native ID whose letter names a different entity type than the lookup's. No record of
 * one type carries another type's letter and every cross-letter lookup 404s upstream, so the
 * request could only fail as a generic not-found; this names the type the ID belongs to instead.
 *
 * Keywords are exempt: their IDs are slugs, and real ones are shaped like native IDs (`P53`,
 * `F1`, `S1`, `A1`), so on a keyword lookup a letter names nothing.
 */
function assertIdMatchesEntityType(id: string, entityType: EntityType): void {
  const letter = entityType === 'keywords' ? undefined : LETTERED_OPENALEX_ID.exec(id)?.[1];
  if (letter === undefined) return;
  const idType = ENTITY_TYPE_BY_ID_LETTER[letter.toUpperCase()];
  if (idType === entityType) return;
  const requested = `it identifies no record among ${entityType}`;
  const shown = capIdEcho(id);
  throw validationError(
    idType
      ? `${shown} is an OpenAlex ${idType.replace(/s$/, '')} ID, which entity_type "${idType}" looks up — ${requested}.`
      : `${shown} is an OpenAlex concept ID — concepts are a deprecated OpenAlex entity type this server does not serve, so ${requested}.`,
    { reason: 'id_type_mismatch', id, entityType, ...(idType ? { idEntityType: idType } : {}) },
  );
}

/**
 * Characters a URL parse reads as structure rather than as part of a by-ID path's ID: `?` and
 * `#` end the path, `\` separates segments on an `https:` URL, and tab, line feed, and carriage
 * return are dropped outright, joining what they separated.
 */
const ID_PATH_STRUCTURE = /[?#\\\t\n\r]/g;

/** A `.` or `..` path segment in any spelling a URL parse resolves — `%2e` is a dot. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/** The most of a refused `id` an error message quotes; `data.id` keeps it whole. */
const ID_ECHO_MAX_CHARS = 200;

/** A refused `id` cut to `ID_ECHO_MAX_CHARS`, so a caller-sized one cannot bloat the message. */
function capIdEcho(id: string): string {
  return id.length > ID_ECHO_MAX_CHARS ? `${id.slice(0, ID_ECHO_MAX_CHARS)}…` : id;
}

/**
 * The by-ID request path for `id`: `/<entityType>/<id>`, with every character a URL parse would
 * read as structure percent-encoded so it stays part of the ID. OpenAlex decodes them back, so a
 * DOI that holds a `#` or `?` reaches the record it names instead of a truncated one.
 *
 * A `.` or `..` segment, plain or percent-encoded, is refused before any request, since encoding
 * cannot keep it inside the path. `/` is left as written, since DOIs carry it, and an encoded
 * `%2F` is one segment to both the parse and OpenAlex. The refusal quotes `callerId`, the
 * identifier as the caller wrote it, rather than the normalized `id` (`doi:…` for a DOI URL).
 */
export function byIdPath(entityType: EntityType, id: string, callerId = id): string {
  const encoded = id.replace(ID_PATH_STRUCTURE, encodeURIComponent);
  const dots = encoded.split('/').find((segment) => DOT_SEGMENT.test(segment));
  if (dots !== undefined) {
    throw validationError(
      `id ${JSON.stringify(capIdEcho(callerId))} holds a "${dots}" path segment, which a ${entityType} lookup by ID does not accept.`,
      { reason: 'id_dot_segment', id: callerId, entityType },
    );
  }
  return `/${entityType}/${encoded}`;
}

/** An identifier the deterministic by-ID path can resolve, with the scheme it was read as. */
export interface ResolvedIdentifier {
  /** The entity types to look the identifier up as, in the order their records are returned. */
  entityTypes: readonly EntityType[];
  /** The value in the form the OpenAlex path segment expects (`doi:10.1038/…`, `W2741809807`). */
  id: string;
  /**
   * Set on a bare native-ID shape, which short names share — keyword `p53` reads as publisher
   * `P53`, and `F1`, `S1`, and `A1` are keywords too — so a lookup that finds no record is no
   * sign the caller meant an ID, and the query is worth searching as a name next. A URL form
   * names its record outright and never carries it.
   */
  mayBeName?: true;
  /** Identifier scheme, for caller-facing messages: `doi`, `orcid`, `openalex`, … */
  scheme: string;
}

/** What `resolveIdentifier()` found. */
export interface IdentifierResolution extends AutocompleteResult {
  /** Set when an arXiv ID resolved to its work: how the lookup reached it. */
  arxiv?: ArxivResolution;
  /**
   * Set when an arXiv ID matched no work for more than the plain miss of both lookups: the works
   * its landing page matched (`candidates`), or the upstream failure that stopped that lookup.
   */
  arxivMiss?: { candidates: string[] } | { fallbackFailedReason: string };
  /** Entity types whose lookup failed upstream while another type returned a record. */
  failedEntityTypes?: EntityType[];
  /**
   * Set when every lookup found nothing and the query ran as a name search instead: `results`
   * then hold that search's matches. `failedReason` names the upstream failure that stopped the
   * search, with `results` empty.
   */
  nameFallback?: { failedReason?: string };
}

/**
 * Classify a query as an identifier, or return `undefined` for a name.
 *
 * `normalizeId()` already knows every shape the by-ID lookup accepts, bare and URL-form alike,
 * and stamps external ones with their scheme prefix — so detection reduces to reading back what
 * it produced. Names never survive that: a name with a colon in it yields a prefix that is in no
 * scheme table, and anything else fails the native-ID pattern.
 *
 * Keywords are the exception, and are read from the URL before it is reduced: their IDs are
 * slugs, so `normalizeId()` turns the URL into a bare word that no longer names an entity type.
 * The URL form is the only keyword spelling that identifies itself — a bare slug is
 * indistinguishable from any other name, and autocomplete is the right answer for it.
 *
 * `requested` (the caller's `entity_type`) narrows an identifier only among the types it can
 * address: a ROR to one of institutions, funders, and publishers, and a Funder Registry DOI to
 * works. Any other type leaves the identifier's own types in place — except `keywords`, under
 * which a bare native-ID shape is a name: keyword IDs are slugs, and `P53` is a keyword.
 *
 * An arXiv ID in any form `parseArxivId()` reads — its 10.48550 DOI included — is scheme `arxiv`,
 * a work under every `requested` type. It is read before `normalizeId()`, which would take the DOI
 * form for a plain DOI; the works lookup reads the arXiv forms itself (see `search()`).
 */
export function inferIdentifier(
  query: string,
  requested?: AutocompleteEntityType,
): ResolvedIdentifier | undefined {
  const trimmed = query.trim();
  const fromUrl = parseOpenAlexUrl(trimmed);
  if (fromUrl?.kind === 'keyword') {
    return { entityTypes: ['keywords'], id: fromUrl.id, scheme: 'openalex' };
  }
  if (fromUrl) return nativeIdentifier(fromUrl.id);

  const arxiv = parseArxivId(trimmed);
  if (arxiv) return { entityTypes: ['works'], id: `doi:${arxivDoi(arxiv.id)}`, scheme: 'arxiv' };

  const normalized = normalizeId(trimmed);

  const colon = normalized.indexOf(':');
  if (colon > 0) {
    const scheme = normalized.slice(0, colon).toLowerCase();
    const types = ownEntry(ENTITY_TYPES_BY_ID_PREFIX, scheme);
    if (!types) return;
    if (scheme === 'doi' && normalized.startsWith(FUNDER_REGISTRY_DOI_PREFIX, colon + 1)) {
      return { entityTypes: [requested === 'works' ? 'works' : 'funders'], id: normalized, scheme };
    }
    const entityTypes = requested !== undefined && types.includes(requested) ? [requested] : types;
    return { entityTypes, id: normalized, scheme };
  }

  if (requested === 'keywords') return;
  const native = nativeIdentifier(normalized);
  return native && { ...native, mayBeName: true };
}

/** A routable native OpenAlex ID as the identifier it is, or undefined for any other value. */
function nativeIdentifier(id: string): ResolvedIdentifier | undefined {
  const letter = ROUTABLE_OPENALEX_ID.exec(id)?.[1];
  if (!letter) return;
  const upper = letter.toUpperCase();
  const entityType = ENTITY_TYPE_BY_ID_LETTER[upper];
  return entityType
    ? { entityTypes: [entityType], id: `${upper}${id.slice(1)}`, scheme: 'openalex' }
    : undefined;
}

/**
 * Reconstruct abstract text from OpenAlex's inverted index format.
 * The API stores abstracts as { word: [position, ...] } — we reverse this to plaintext.
 * Inverted indices are ~2x the token cost of plaintext for the same information, so
 * we collapse them when present and drop the raw index to keep responses lean.
 */
function reconstructAbstract(invertedIndex: Record<string, number[]>): string {
  const words: [number, string][] = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    for (const pos of positions) {
      words.push([pos, word]);
    }
  }
  words.sort((a, b) => a[0] - b[0]);
  return words.map(([, word]) => word).join(' ');
}

/**
 * The `merged_ids` member of a list or `group_by` page's `meta`: each `{id, merge_into_id}` pair
 * OpenAlex sent with both values strings, nothing else of the entry, and no member at all when
 * it sent none (gh #155).
 */
function mergedIdsMeta(value: unknown): { merged_ids?: MergedId[] } {
  const pairs = (Array.isArray(value) ? value : []).flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.id === 'string' && typeof entry.merge_into_id === 'string'
      ? [{ id: entry.id, merge_into_id: entry.merge_into_id }]
      : [],
  );
  return pairs.length > 0 ? { merged_ids: pairs } : {};
}

/**
 * Whether OpenAlex stopped the list or `group_by` query this `meta` came with after 5 seconds and
 * answered with what it had found by then. It sends the key only when it is true.
 */
function timedOut(meta: { timed_out?: unknown }): boolean {
  return meta.timed_out === true;
}

/** A page of records as a list request or a query object answers it. */
interface UpstreamPage {
  meta: Pick<SearchResult['meta'], 'count' | 'next_cursor' | 'per_page'> & {
    merged_ids?: unknown;
    rerank_reason?: unknown;
    reranked?: unknown;
    timed_out?: unknown;
  };
  results: EntityRecord[];
}

/** The page as the service returns it: OpenAlex's flags checked, and its records normalized. */
function readPage(
  { meta, results }: UpstreamPage,
  { entityType, select }: Pick<SearchParams, 'entityType' | 'select'>,
): Pick<SearchResult, 'meta' | 'results'> {
  const {
    merged_ids: mergedIds,
    rerank_reason: rerankReason,
    reranked,
    timed_out: _timedOut,
    ...upstreamMeta
  } = meta;
  return {
    meta: {
      ...upstreamMeta,
      next_cursor: meta.next_cursor ?? null,
      ...mergedIdsMeta(mergedIds),
      ...(typeof reranked === 'boolean' && {
        reranked,
        ...(typeof rerankReason === 'string' && { rerank_reason: rerankReason }),
      }),
      ...(timedOut(meta) && { timed_out: true as const }),
    },
    results: normalizeEntityRecords(results, authorListShape(entityType, select)),
  };
}

/** Is `value` an abstract's inverted index, rather than the null OpenAlex sends for no abstract? */
function isInvertedIndex(value: unknown): value is Record<string, number[]> {
  return isRecord(value);
}

/**
 * Normalize provider text on one record, once, at the service boundary — both response surfaces
 * read the result, and nothing downstream normalizes again. `abstract_inverted_index` becomes
 * `abstract`: the text, or null when OpenAlex holds none. OpenAlex sends that key, null or not,
 * whenever it is selected, so a record without it is one whose abstract was not requested, and it
 * gets no `abstract`.
 */
function normalizeEntityRecord(record: EntityRecord): EntityRecord {
  if (!Object.hasOwn(record, 'abstract_inverted_index')) return normalizeProviderValue(record);

  const { abstract_inverted_index: index, ...rest } = record;
  // Normalize the reconstructed abstract, not the index — `normalizeProviderValue` only walks
  // values, so entities and markup living in inverted-index word keys (`"&amp;"`, `"<!--"`)
  // would otherwise survive, and a tag split across words only exists once they are joined.
  return {
    ...normalizeProviderValue(rest),
    abstract: isInvertedIndex(index) ? normalizeProviderText(reconstructAbstract(index)) : null,
  };
}

/** A string field of `value`, or null when it is absent or not a string. */
function stringOrNull(value: Record<string, unknown>, key: string): string | null {
  const field = value[key];
  return typeof field === 'string' ? field : null;
}

/** One `author_list` entry: the authorship's author as `{id, display_name, orcid}`. */
function authorListEntry(authorship: unknown): Record<string, string | null> {
  const author = isRecord(authorship) && isRecord(authorship.author) ? authorship.author : {};
  return {
    id: stringOrNull(author, 'id'),
    display_name: stringOrNull(author, 'display_name'),
    orcid: stringOrNull(author, 'orcid'),
  };
}

/**
 * What a works request's `select` asks the server to derive from `authorships`: `author_list`,
 * and whether `authorships` itself was asked for too (by name, by its `authors` alias, by a
 * dotted `authorships.*` name, or by `*`) and so stays on the record. Read from the split names,
 * so `author_list` inside a comma-joined entry counts.
 */
interface AuthorListShape {
  keepAuthorships: boolean;
}

function authorListShape(
  entityType: SearchParams['entityType'],
  select: readonly string[] | undefined,
): AuthorListShape | undefined {
  if (entityType !== 'works' || !select) return;
  const names = selectNames(select);
  if (!names.includes(AUTHOR_LIST_FIELD)) return;
  return {
    keepAuthorships: names.some(
      (name) =>
        name === '*' ||
        (name !== AUTHOR_LIST_FIELD && translateSelectField('works', name) === 'authorships'),
    ),
  };
}

/**
 * Add `author_list` to a normalized works record, derived from its `authorships`, and drop
 * `authorships` unless the caller selected it too. A record OpenAlex returned without
 * `authorships` gets no `author_list` — there is nothing to derive it from.
 */
function withAuthorList(record: EntityRecord, shape: AuthorListShape): EntityRecord {
  const { authorships, ...rest } = record;
  if (!Array.isArray(authorships)) return record;
  return {
    ...(shape.keepAuthorships ? record : rest),
    [AUTHOR_LIST_FIELD]: authorships.map(authorListEntry),
  };
}

function normalizeEntityRecords(
  results: EntityRecord[],
  authorList?: AuthorListShape,
): EntityRecord[] {
  return results.map((record) => {
    const normalized = normalizeEntityRecord(record);
    return authorList ? withAuthorList(normalized, authorList) : normalized;
  });
}

/** Entity type → the record field holding its canonical external identifier. */
const EXTERNAL_ID_FIELD: Partial<Record<EntityType, string>> = {
  authors: 'orcid',
  institutions: 'ror',
  sources: 'issn_l',
  works: 'doi',
};

function stringField(record: EntityRecord, field: string | undefined): string | null {
  const value = field === undefined ? undefined : record[field];
  return typeof value === 'string' ? value : null;
}

function numberField(record: EntityRecord, field: string): number | null {
  const value = record[field];
  return typeof value === 'number' ? value : null;
}

/**
 * Autocomplete ships a one-line disambiguation hint that a singleton entity record has no field
 * for. Rebuild the closest equivalent from the curated default projection the lookup already
 * returns, so no extra field has to be requested. Types whose default projection carries nothing
 * comparable get `null` rather than a filler string — and losing the hint costs little here,
 * since an exact identifier leaves nothing to disambiguate.
 */
function deriveHint(entityType: EntityType, record: EntityRecord): string | null {
  switch (entityType) {
    case 'authors': {
      const institutions = record.last_known_institutions;
      const first = Array.isArray(institutions) ? institutions[0] : undefined;
      return isRecord(first) && typeof first.display_name === 'string' ? first.display_name : null;
    }
    case 'institutions':
      return stringField(record, 'country_code');
    case 'sources':
      return stringField(record, 'host_organization_name');
    case 'works': {
      const year = numberField(record, 'publication_year');
      return year === null ? null : String(year);
    }
    default:
      return null;
  }
}

/**
 * Shape a singleton entity record like an autocomplete match, so both resolution paths of
 * `openalex_resolve_name` return one result type. `entity_type` is singularized to match what
 * the autocomplete endpoint emits (`work`, not `works`), and `works_count` stays null on works —
 * a work has no works of its own, which is the same thing autocomplete reports.
 */
export function toAutocompleteRecord(
  entityType: EntityType,
  record: EntityRecord,
): AutocompleteRecord {
  return {
    cited_by_count: numberField(record, 'cited_by_count') ?? 0,
    display_name: record.display_name,
    entity_type: entityType.replace(/s$/, ''),
    external_id: stringField(record, EXTERNAL_ID_FIELD[entityType]),
    hint: deriveHint(entityType, record),
    id: record.id,
    ...(record.is_pulled === true && { is_pulled: true }),
    works_count: numberField(record, 'works_count'),
  };
}

/**
 * Fields the output schema declares as required on every result item. Always prepended
 * to caller-supplied `select` so the upstream projection can't drop them and break
 * output validation downstream of a successful API call.
 */
const REQUIRED_SEARCH_FIELDS = ['id', 'display_name'] as const;

/** The works field holding the reranker's score, which only a reranked record carries. */
export const RERANK_SCORE_FIELD = 'rerank_score';

/**
 * Works-only `select` field aliases. LLM callers reach for intuitive names that don't match
 * OpenAlex's vocabulary; renaming on the way out keeps tool ergonomics aligned with caller
 * priors. Canonical names pass through unchanged. Two names arrive under another key:
 * `abstract`, reconstructed from `abstract_inverted_index`, and `author_list`, reduced from
 * `authorships` — every other alias is a pure key rename.
 */
const SELECT_ALIASES_WORKS: Record<string, string> = {
  abstract: 'abstract_inverted_index',
  [AUTHOR_LIST_FIELD]: 'authorships',
  authors: 'authorships',
  year: 'publication_year',
};

/**
 * Bibliometric leaves that live under `summary_stats` upstream. `select` projects top-level
 * fields only — OpenAlex rejects the bare leaf name — so a caller asking for `h_index` gets a
 * 400 listing 21 field names, none of which resemble what they asked for. Widening the leaf to
 * its parent makes the first call succeed and returns the requested metric inside the object it
 * actually lives in.
 */
const SELECT_ALIASES_SUMMARY_STATS: Record<string, string> = {
  '2yr_mean_citedness': 'summary_stats',
  h_index: 'summary_stats',
  i10_index: 'summary_stats',
};

/**
 * Sources-only `select` rename: OpenAlex names a journal's publisher `host_organization_name` —
 * for a repository it names the hosting institution — and token-overlap suggestions cannot reach
 * it from `publisher`. Select only: the filter, sort, and group_by sides have no single target
 * (`host_organization` and `host_organization_lineage` both read as "publisher"), so `publisher`
 * there keeps its 400.
 */
const SELECT_ALIASES_SOURCES: Record<string, string> = {
  publisher: 'host_organization_name',
};

/**
 * Works `select` leaves that live under `open_access` upstream. OpenAlex rejects each bare name
 * (`is_oa is not a valid select field. Did you mean: is_xpac, …`) with no suggestion pointing at
 * the parent, though its filter side takes `is_oa` and `oa_status` as aliases of their
 * `open_access.` forms. Works only: sources project `is_oa` as a top-level field of their own,
 * and the other OA leaves elsewhere have several possible parents or none.
 */
const SELECT_ALIASES_OPEN_ACCESS: Record<string, string> = {
  any_repository_has_fulltext: 'open_access',
  is_oa: 'open_access',
  oa_status: 'open_access',
  oa_url: 'open_access',
};

/**
 * Works-only `filter` key aliases. Same shape as `SELECT_ALIASES_WORKS` — LLM callers reach
 * for `cited_works` (the semantic phrasing) and `year` (universal in REST), neither of which
 * upstream accepts. Renames are fail-open: misses pass through to upstream and surface its
 * helpful 400 with the valid-field list.
 */
const FILTER_ALIASES_WORKS: Record<string, string> = {
  cited_works: 'cites',
  year: 'publication_year',
};

/** Per entity type, the `select` names that are another field's own name: renames. */
const SELECT_RENAMES: Partial<Record<EntityType, Record<string, string>>> = {
  works: SELECT_ALIASES_WORKS,
  sources: SELECT_ALIASES_SOURCES,
};

/**
 * Per entity type, the leaf names `select` answers with the top-level object holding them.
 * `summary_stats` exists on authors, sources, institutions, publishers, and funders, verified
 * against `api.openalex.org`; works, topics, keywords, and awards carry no such field and reject
 * it in `select`, so a bibliometric leaf there keeps its upstream 400.
 */
const SELECT_LEAF_PARENTS: Partial<Record<EntityType, Record<string, string>>> = {
  works: SELECT_ALIASES_OPEN_ACCESS,
  authors: SELECT_ALIASES_SUMMARY_STATS,
  sources: SELECT_ALIASES_SUMMARY_STATS,
  institutions: SELECT_ALIASES_SUMMARY_STATS,
  publishers: SELECT_ALIASES_SUMMARY_STATS,
  funders: SELECT_ALIASES_SUMMARY_STATS,
};

/**
 * Each entity type's top-level `select` fields as OpenAlex lists them (`field-catalog.json`). A
 * dotted name opening with one of them is answered with that field: `select` projects top-level
 * fields only, and OpenAlex rejects every dotted path.
 */
const TOP_LEVEL_SELECT_FIELDS: ReadonlyMap<EntityType, ReadonlySet<string>> = new Map(
  ENTITY_TYPES.map((entityType) => [
    entityType,
    new Set(UPSTREAM_FIELD_CATALOG[entityType].select),
  ]),
);

/** The upstream field one `select` name projects, and whether it holds the name (a widening). */
interface SelectProjection {
  field: string;
  widened: boolean;
}

/**
 * Project one caller `select` name. A rename is the same field under another name (`year` →
 * `publication_year`, `publisher` → `host_organization_name`, `authors` and `author_list` →
 * `authorships`). A widening answers a nested name with the top-level object holding it:
 * `h_index` → `summary_stats`, works `is_oa` → `open_access`, and a dotted name whose first
 * segment is a top-level select field of the entity type (`primary_location.source.display_name`
 * → `primary_location`). Any other name passes through, so upstream's 400 names it — a dotted
 * name opening with no select field (`foo.bar`, works `summary_stats.h_index`) included.
 */
function projectSelectName(entityType: SearchParams['entityType'], name: string): SelectProjection {
  const renamed = ownEntry(SELECT_RENAMES[entityType], name);
  if (renamed !== undefined) return { field: renamed, widened: false };
  const dot = name.indexOf('.');
  const head = dot > 0 ? name.slice(0, dot) : undefined;
  const parent =
    ownEntry(SELECT_LEAF_PARENTS[entityType], name) ??
    (head !== undefined && TOP_LEVEL_SELECT_FIELDS.get(entityType)?.has(head) ? head : undefined);
  return parent === undefined ? { field: name, widened: false } : { field: parent, widened: true };
}

/**
 * The names one caller `select` entry holds. An entry holding a comma is OpenAlex's own
 * comma-joined `select=` syntax: split on the commas, each piece trimmed, the empty ones dropped
 * (OpenAlex itself accepts `id,doi,,title` and `id, doi`). Any other entry is one name, as sent,
 * so every entry that worked unsplit sends the same request.
 */
export function splitSelectEntry(entry: string): string[] {
  if (!entry.includes(',')) return [entry];
  return entry
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

/** Every name a caller's `select` holds, comma-joined entries split. */
function selectNames(select: readonly string[]): string[] {
  return select.flatMap(splitSelectEntry);
}

/**
 * Translate caller-friendly names in `select` to the upstream OpenAlex fields and guarantee the
 * schema-required fields (`id`, `display_name`) are always projected. `abstract` is
 * reconstructed from `abstract_inverted_index` in the response — the API itself only accepts
 * the latter — so we accept either on input and forward the upstream name. Keeps tool
 * ergonomics symmetric with the response shape.
 *
 * Translation is fail-open: an unmapped name passes through and surfaces upstream's 400 with
 * its valid-field list. Several names can share one upstream field (summary_stats leaves;
 * `author_list` beside `authorships`; `is_oa` beside `open_access`), so the list is deduped after
 * translation rather than before.
 */
function translateSelect(entityType: SearchParams['entityType'], names: string[]): string[] {
  const upstream = [...REQUIRED_SEARCH_FIELDS, ...names].map((name) =>
    translateSelectField(entityType, name),
  );
  return Array.from(new Set(upstream));
}

/** The upstream field one caller `select` name projects to (see `projectSelectName`). */
function translateSelectField(entityType: SearchParams['entityType'], field: string): string {
  return projectSelectName(entityType, field).field;
}

/** A comma-joined `select` entry and the names it split into. */
export interface SelectSplit {
  entry: string;
  names: string[];
}

/** A nested `select` name and the top-level field returned for it. */
export interface SelectWidening {
  field: string;
  name: string;
}

/** What the projection made of a caller's `select` beyond renames. */
export interface SelectReport {
  splits: SelectSplit[];
  widenings: SelectWidening[];
}

/**
 * Report what the projection made of a caller's `select` beyond renames, for the notices that
 * disclose it: each comma-joined entry and the names it split into, and each nested name
 * answered with the top-level field holding it. Mirrors `resolveSelect`: an omitted or empty
 * `select` takes the curated default, which names no nested field, and `*` projects nothing, so
 * it widens nothing. Renames stay unreported — the caller gets the field it named.
 */
export function reportSelect(
  entityType: SearchParams['entityType'],
  select: readonly string[] | undefined,
): SelectReport {
  if (!select?.length) return { splits: [], widenings: [] };
  const splits = new Map<string, string[]>();
  for (const entry of select) {
    if (entry.includes(',')) splits.set(entry, splitSelectEntry(entry));
  }
  const names = selectNames(select);
  const widenings = new Map<string, string>();
  if (!names.includes('*')) {
    for (const name of names) {
      const { field, widened } = projectSelectName(entityType, name);
      if (widened) widenings.set(name, field);
    }
  }
  return {
    splits: Array.from(splits, ([entry, split]) => ({ entry, names: split })),
    widenings: Array.from(widenings, ([name, field]) => ({ name, field })),
  };
}

/**
 * The record key one caller-supplied `select` name lands under: `author_list` keeps its own
 * name; any other name lands under the upstream field it projects (`authors` → `authorships`).
 * Exported so a tool can find the array a one-field projection returns.
 */
export function selectRecordKey(entityType: SearchParams['entityType'], field: string): string {
  return entityType === 'works' && field === AUTHOR_LIST_FIELD
    ? field
    : translateSelectField(entityType, field);
}

/**
 * A table's own entry for `key`, or undefined. The alias and scheme tables are plain object
 * literals, so a bracket read of a caller-supplied `constructor` or `__proto__` returns the
 * inherited `Object.prototype` member instead of missing.
 */
function ownEntry<V>(table: Record<string, V> | undefined, key: string): V | undefined {
  return table !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * Resolve the upstream `select` projection for an entity request — applied identically to
 * single-entity ID lookups and search/filter/list calls.
 *
 * - omitted or empty → the curated `DEFAULT_SELECT` for the entity type, keeping responses lean
 *   (full records run 20-70 KB);
 * - names `'*'` → the full record: returns `undefined` so the caller omits `select` entirely
 *   (OpenAlex has no `select=*` wildcard — the sentinel is consumed here, not forwarded);
 * - explicit field list → those fields, with `id`/`display_name` guaranteed and aliases
 *   translated.
 *
 * Comma-joined entries split after the default is decided, so `[","]` asks for `id` and
 * `display_name` alone, as `[""]` does, rather than for the default.
 */
function resolveSelect(
  entityType: SearchParams['entityType'],
  select: readonly string[] | undefined,
): string[] | undefined {
  const names = select?.length ? selectNames(select) : DEFAULT_SELECT[entityType];
  if (names.includes('*')) return;
  return translateSelect(entityType, names);
}

/**
 * A bare OpenAlex ID the `openalex` filter accepts as a value, in either case. Combined with
 * `parseOpenAlexUrl()` for the URL spellings and with pipe-splitting in `isOpenAlexFilterValue`
 * to detect OR-joined ID lists.
 */
const OPENALEX_ID_VALUE_PATTERN = /^[WAISTKPFCG]\d+$/i;

/** One `id` filter segment as the bare ID it names, or the segment itself when it is no URL. */
function filterSegmentId(segment: string): string {
  const trimmed = segment.trim();
  const fromUrl = parseOpenAlexUrl(trimmed);
  return fromUrl?.kind === 'native' ? fromUrl.id : trimmed;
}

/**
 * Detect a value the `id:` filter would carry — OpenAlex IDs, bare or in any URL spelling
 * `parseOpenAlexUrl()` reads, optionally pipe-joined for OR semantics. When matched, `id` is
 * rewritten to `openalex` (the canonical filter key) and the value is forwarded as written:
 * upstream accepts every one of those spellings, and the space around a `|`. Awards and keywords
 * are the exceptions (see `translateFilters`). Stricter than any value so a future generic
 * upstream `id:` filter wouldn't be shadowed — only values that read as OpenAlex IDs get
 * redirected.
 * Exported for the timing suite, which runs it on caller-sized values.
 */
export function isOpenAlexFilterValue(value: string): boolean {
  return value
    .split('|')
    .every((segment) => OPENALEX_ID_VALUE_PATTERN.test(filterSegmentId(segment)));
}

/**
 * An `id` filter value for awards, which have no `openalex` filter (a 400) and whose `id` filter
 * matches only the `https://openalex.org/G…` URL — a bare `G…`, in either case, matches nothing
 * with no error. Each OR segment is rewritten to that URL, its letter upper-cased.
 */
function awardIdFilterValue(value: string): string {
  return value
    .split('|')
    .map((segment) => {
      const id = filterSegmentId(segment);
      return `https://openalex.org/${id.charAt(0).toUpperCase()}${id.slice(1)}`;
    })
    .join('|');
}

/**
 * Rewrite one caller-supplied filter key to the upstream OpenAlex name, before the
 * value-dependent `id` rewrite. Exported so the citation-graph tool can check a caller's key
 * against the ones `direction` reserves: checking the raw key alone let `cited_works` past the
 * guard, and it then aliased onto `cites` and collided with the direction's own value.
 *
 * Misses fall through unchanged so upstream's 400 with the valid-field list still fires for
 * typos no map can preempt.
 */
export function translateFilterKey(entityType: SearchParams['entityType'], key: string): string {
  return entityType === 'works' ? (ownEntry(FILTER_ALIASES_WORKS, key) ?? key) : key;
}

/**
 * Rewrite caller-supplied filter keys to the upstream OpenAlex names. Works-only key map plus
 * an `id` → `openalex` rewrite when the value looks like an OpenAlex ID, on every type but two
 * that have no `openalex` filter: awards, whose ID values stay under `id` in the URL form it
 * matches (`awardIdFilterValue`), and keywords, whose `id` filter takes the value as written.
 * Every other value passes through unchanged.
 *
 * Emits clauses rather than a record because an alias and its canonical name are two separate
 * constraints that resolve to one key — `{year: "2020", publication_year: "2024"}` is a request
 * for works in both years. A record kept only whichever came last, so JSON property order
 * silently decided the result set. Both are sent, matching OpenAlex's own repeated-key AND.
 * Clauses that resolve to an identical key *and* value are deduplicated: restating one
 * constraint changes nothing upstream.
 */
function translateFilters(
  entityType: SearchParams['entityType'],
  filters: Record<string, string>,
): FilterClause[] {
  const out: FilterClause[] = [];
  for (const [rawKey, rawValue] of Object.entries(filters)) {
    const aliased = translateFilterKey(entityType, rawKey);
    const openAlexIds = aliased === 'id' && isOpenAlexFilterValue(rawValue);
    const finalKey =
      openAlexIds && entityType !== 'awards' && entityType !== 'keywords' ? 'openalex' : aliased;
    const value = openAlexIds && entityType === 'awards' ? awardIdFilterValue(rawValue) : rawValue;
    if (out.some(([key, existing]) => key === finalKey && existing === value)) continue;
    out.push([finalKey, value]);
  }
  return out;
}

/**
 * The `filter` parameter a search, group_by, or name search over `filters` sends: keys
 * translated, then each clause built by `buildFilterString()`, whose pre-flight throws
 * (`comma_in_filter_value`, `doi_prefix_list_in_filter_value`, `invalid_country_code`,
 * `invalid_range_in_filter_value`, `mixed_and_or_in_filter_value`, `quote_in_filter_value`,
 * `too_many_wikidata_ids`, `unmatched_quote_in_filter_value`) it shares.
 * Exported so a tool that spends a request before its search — the citation graph's seed lookup —
 * can run those checks first and fail without one.
 */
export function buildSearchFilter(
  entityType: SearchParams['entityType'],
  filters: Record<string, string>,
): string {
  return buildFilterString(translateFilters(entityType, filters));
}

/**
 * The clauses a list request filters by: the caller's, then the works it is limited to. OpenAlex
 * ANDs the two `openalex` clauses of a caller who filters by that key too.
 */
function filterClauses({
  entityType,
  filters,
  workIds,
}: Pick<SearchParams, 'entityType' | 'filters' | 'workIds'>): FilterClause[] {
  const clauses = hasEntries(filters) ? translateFilters(entityType, filters) : [];
  return workIds ? [...clauses, ['openalex', workIds.join('|')]] : clauses;
}

/** The most values OpenAlex reads in one filter's `|` list. */
const MAX_FILTER_VALUES = 100;

/**
 * The longest URL `fitFilter()` leaves as built. OpenAlex answers a request line (method, path,
 * query, and HTTP version) over 8,190 bytes with HTTP 400.
 */
const MAX_REQUEST_URL_LENGTH = 8_190;

/**
 * How long a request and the ones it leads to may take together, counted from the start of the
 * first: an identifier lookup and the name search `resolveIdentifier()` runs after a bare native-ID
 * miss, the landing-page lookup and refetch an arXiv DOI miss leads to (`workByArxivId`), and a
 * name search and its second request (`autocomplete`). It bounds what follows the first request,
 * never the first itself. One request's own worst case — three 10 s
 * attempts and up to ~3.75 s of jittered backoff — is ~34 s, so a first request that settles inside
 * its retry budget still leaves the next one full attempt, and the call settles by 45 s, inside the
 * 60 s an MCP client waits. A lookup that ran past it (a long upstream `Retry-After`) leaves no
 * time, and the next request reports a timeout without being sent.
 */
const FALLBACK_DEADLINE_MS = 45_000;

/**
 * The most a name search's second request may add to the wait for rows already in hand, every
 * attempt included. Autocomplete answers in about 200 ms, and the search without this request is
 * complete but for what the caller is then told is missing.
 */
const SECOND_LOOKUP_DEADLINE_MS = 5_000;

/** The most landing-page rows an arXiv lookup reads; more than one counted row is already a tie. */
const ARXIV_LANDING_PAGE_ROWS = 25;

function hasEntries(record?: Record<string, string>): record is Record<string, string> {
  return record !== undefined && Object.keys(record).length > 0;
}

/**
 * The works view switches as OpenAlex's query parameters, each present only when set — `false`
 * included — so a request setting none is the default-view URL it always was.
 */
function worksViewParams(view: WorksView): Record<string, string> {
  return {
    ...(view.corpus !== undefined && { corpus: view.corpus }),
    ...(view.includePulled !== undefined && { include_pulled: String(view.includePulled) }),
    ...(view.includeParts !== undefined && { include_parts: String(view.includeParts) }),
  };
}

function getSearchParamKey(searchMode?: SearchParams['searchMode']): string {
  switch (searchMode) {
    case 'exact':
      return 'search.exact';
    case 'semantic':
      return 'search.semantic';
    default:
      return 'search';
  }
}

/**
 * Translate one sort key to OpenAlex syntax: a leading `-` becomes a `:desc` suffix, and a
 * bare `relevance_score` is coerced to descending (ascending relevance is never the intent).
 * Anything else — including a key that already carries `:desc` — passes through.
 */
function normalizeSortKey(key: string): string {
  if (key.startsWith('-')) return `${key.slice(1)}:desc`;
  if (key === 'relevance_score') return 'relevance_score:desc';
  return key;
}

/**
 * OpenAlex accepts comma-separated sort keys (`publication_year:desc,cited_by_count`), so
 * each key is normalized independently. Treating the value as a single field moved the
 * descending marker onto the last key, silently flipping the dash-prefixed one to ascending.
 * Exported so the search tool can tell a sort by relevance alone, in any spelling, from another.
 */
export function normalizeSort(sort?: string): string | undefined {
  if (!sort) return;
  return sort
    .split(',')
    .map((key) => normalizeSortKey(key.trim()))
    .join(',');
}

/** Recovery for an arXiv miss whose landing page several works hold an arXiv location at. */
const ARXIV_CANDIDATES_HINT =
  'Retry with one of the OpenAlex work IDs in data.candidates in place of the arXiv ID; each holds an arXiv location at its landing page, so pick the one whose record matches the paper.';

/** Recovery for an arXiv miss whose landing-page lookup failed upstream. */
const ARXIV_FALLBACK_FAILED_HINT =
  'Retry the call: no work carries this arXiv DOI, and the landing-page lookup that finds an arXiv work without one failed upstream, so a retry may find the work.';

/** Recovery for an arXiv miss whose landing-page lookup was refused for a spent daily budget. */
const ARXIV_BUDGET_EXHAUSTED_HINT =
  "No work carries this arXiv DOI, and the landing-page lookup that finds an arXiv work without one was refused: this server's daily OpenAlex budget is spent. Retry after the budget refills, which it does once a day.";

/**
 * The reason a failure that says nothing of the answer already in hand is reported under, or
 * undefined for one to throw as classified. A query OpenAlex stopped as too slow counts beside the
 * transient ones: it is `retryable: false` so that nothing resends it, not because the caller's
 * call was wrong.
 */
function passingFailureReason(error: McpError): string | undefined {
  return error.code === JsonRpcErrorCode.Timeout || defaultIsTransient(error)
    ? NORMALIZED_THROW_BY_CODE[error.code]?.reason
    : undefined;
}

/**
 * The reason to report a failed arXiv landing-page lookup under, or undefined for a failure to
 * throw as classified. A passing failure and a spent budget leave the DOI's miss standing, since
 * a later call can still find the work; a caller cancellation, and a request OpenAlex refused, are
 * not the lookup's to absorb.
 */
function landingPageFailureReason(error: unknown, signal: AbortSignal): string | undefined {
  if (signal.aborted || !(error instanceof McpError)) return;
  if (error.data?.reason === BUDGET_EXHAUSTED_REASON) return BUDGET_EXHAUSTED_REASON;
  return passingFailureReason(error);
}

/**
 * The bare `W…` ID of a landing-page row that counts: one with a location at one of `urls` that
 * arXiv itself serves. Undefined for any other row, a malformed one included.
 */
function arxivLandingWorkId(row: unknown, urls: readonly string[]): string | undefined {
  if (!isRecord(row) || typeof row.id !== 'string' || !Array.isArray(row.locations)) return;
  const served = row.locations.some(
    (location) =>
      isRecord(location) &&
      typeof location.landing_page_url === 'string' &&
      urls.includes(location.landing_page_url) &&
      isRecord(location.source) &&
      location.source.id === ARXIV_SOURCE_ID,
  );
  return served ? OPENALEX_WORK_URL.exec(row.id)?.[1] : undefined;
}

/** The `arxivMiss` an arXiv lookup's `entity_not_found` carries, or undefined for a plain miss. */
function arxivMissDetail(error: McpError): IdentifierResolution['arxivMiss'] {
  const { candidates, fallbackFailedReason } = error.data ?? {};
  if (Array.isArray(candidates)) return { candidates: candidates.map(String) };
  if (typeof fallbackFailedReason === 'string') return { fallbackFailedReason };
  return;
}

class OpenAlexService {
  private readonly client = new OpenAlexClient();

  /**
   * Shorten `queryParams.filter` when the request it belongs to is longer than OpenAlex reads, which
   * writing a value in every form that matches can do to a list that fits as given. Each step gives
   * up more than the one before it, and the first that fits is sent:
   *
   * 1. A bare ROR stays bare where OpenAlex matches it as it does its URL, which changes no result.
   * 2. A whole-text value with whitespace at its ends goes out trimmed alone, not as given too.
   * 3. Every bare ROR stays bare. The keys where one then matches nothing are returned, for the
   *    caller to be told.
   *
   * Called once every other parameter is set. A request still too long is left to OpenAlex's own
   * refusal.
   */
  private fitFilter(
    path: string,
    queryParams: Record<string, string>,
    entityType: EntityType,
    filters: Record<string, string> | undefined,
    workIds?: readonly string[],
  ): FilterFit {
    if (!hasEntries(filters)) return {};
    const fits = () => this.client.requestUrlLength(path, queryParams) <= MAX_REQUEST_URL_LENGTH;
    if (fits()) return {};
    const clauses = filterClauses({ entityType, filters, workIds });
    queryParams.filter = buildFilterString(clauses, 'matching');
    if (fits()) return {};
    const trimmed = clauses.map(
      ([key, value]): FilterClause => [key, trimmedWholeText(key, value)],
    );
    queryParams.filter = buildFilterString(trimmed, 'matching');
    if (fits()) return {};
    queryParams.filter = buildFilterString(trimmed, 'all');
    const unmatched = unmatchedRorKeys(filters);
    return unmatched.length > 0 ? { unmatchedRorKeys: unmatched } : {};
  }

  /**
   * Search/filter/sort entities, or retrieve a single entity by ID. A works `id` that reads as an
   * arXiv ID is looked up through `workByArxivId`. `params.deadlineMs` bounds every request sent.
   */
  async search(params: SearchParams, ctx: Context): Promise<SearchResult> {
    // Singleton lookup by ID
    if (params.id) {
      const arxivId = params.entityType === 'works' ? parseArxivId(params.id) : undefined;
      if (arxivId) return this.workByArxivId(arxivId, params, ctx);

      const normalizedId = normalizeId(params.id);
      assertIdMatchesEntityType(normalizedId, params.entityType);
      const select = resolveSelect(params.entityType, params.select);

      const data = (await this.client.request(
        byIdPath(params.entityType, normalizedId, params.id),
        select ? { select: select.join(',') } : {},
        ctx,
        { deadlineMs: params.deadlineMs },
      )) as EntityRecord;

      return {
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: normalizeEntityRecords([data], authorListShape(params.entityType, params.select)),
      };
    }

    if (params.workIds && params.workIds.length > MAX_FILTER_VALUES) {
      return this.listManyWorks(params, params.workIds, ctx);
    }

    // Search/filter/list
    const queryParams: Record<string, string> = {};

    if (params.query) {
      queryParams[getSearchParamKey(params.searchMode)] = params.query;
    }

    const clauses = filterClauses(params);
    if (clauses.length > 0) queryParams.filter = buildFilterString(clauses);
    // The sample's population request below copies these, so it counts the same view.
    Object.assign(queryParams, worksViewParams(params));

    const sort = normalizeSort(params.sort);
    if (sort) {
      // Translate "-field" prefix to "field:desc" (OpenAlex API syntax)
      queryParams.sort = sort;
    }

    if (params.rerank) queryParams.rerank = 'true';

    const select = resolveSelect(params.entityType, params.select);
    if (select) {
      // OpenAlex leaves the score off a reranked record unless `select` names it.
      if (params.rerank && !select.includes(RERANK_SCORE_FIELD)) select.push(RERANK_SCORE_FIELD);
      queryParams.select = select.join(',');
    }

    // `per_page` sizes every page, a sample's included: OpenAlex draws `sample` records and
    // serves them `per_page` at a time, so a draw larger than one page is walked with `page`.
    queryParams.per_page = String(params.perPage ?? 25);
    if (params.sample !== undefined) {
      queryParams.sample = String(params.sample);
      if (params.seed !== undefined) queryParams.seed = params.seed;
    }

    // Semantic search and samples walk with `page` — OpenAlex answers `search.semantic` plus a
    // cursor with a 400, and pages a seeded draw by number. Every other listing walks by cursor.
    // The tool rejects `cursor` on either, `sample` under semantic mode (OpenAlex ignores it
    // there, and the population request below would pair `search.semantic` with `cursor=*`),
    // `sample` beside `sort` (OpenAlex refuses the pair), and a sample `page` past 1 with no
    // `seed` or past record 10,000 (both 400s upstream), so none reaches this method.
    if (params.searchMode === 'semantic' || params.sample !== undefined) {
      if (params.page !== undefined) queryParams.page = String(params.page);
    } else {
      queryParams.cursor = params.cursor ?? '*';
    }

    const fitted = this.fitFilter(
      `/${params.entityType}`,
      queryParams,
      params.entityType,
      params.filters,
      params.workIds,
    );
    const searchRequest = this.client.request(`/${params.entityType}`, queryParams, ctx, {
      deadlineMs: params.deadlineMs,
    }) as Promise<UpstreamPage>;

    // Sampling: OpenAlex returns the drawn size, min(sample, population), in `meta.count`, not
    // the population matching the filters. The output schema documents `count` as "Total
    // results matching the query/filters" — issue a parallel per_page=1 lookup without the
    // sample's own parameters to recover the true population and overwrite `count` with it.
    let populationRequest: Promise<{ meta: { count: number; timed_out?: unknown } }> | undefined;
    if (params.sample !== undefined) {
      const { sample: _sample, seed: _seed, page: _page, ...filterParams } = queryParams;
      populationRequest = this.client.request(
        `/${params.entityType}`,
        { ...filterParams, per_page: '1', cursor: '*' },
        ctx,
        { deadlineMs: params.deadlineMs },
      ) as Promise<{ meta: { count: number; timed_out?: unknown } }>;
    }

    const [data, populationData] = await Promise.all([searchRequest, populationRequest]);
    const page = readPage(data, params);
    const pageStopped = page.meta.timed_out === true;
    const countStopped = populationData !== undefined && timedOut(populationData.meta);

    return {
      ...page,
      meta: {
        ...page.meta,
        ...(populationData !== undefined && { count: populationData.meta.count }),
        ...(countStopped && { timed_out: true as const }),
      },
      ...(populationData !== undefined &&
        pageStopped !== countStopped && { stoppedSampleRequest: pageStopped ? 'draw' : 'count' }),
      ...fitted,
    };
  }

  /**
   * List more works than the `openalex` filter takes as one list that OpenAlex sorts, counts, and
   * pages, through its query object.
   *
   * The caller's filters are applied by the works list first, to `MAX_FILTER_VALUES` of the works at
   * a time, and only the works they leave go on. OpenAlex's translator to a query object is no
   * substitute: it refuses values that list takes (`publication_year:!2016-2018`, a range in a `|`
   * list, an SDG URL), takes one it refuses (`is_oa:!true`), and never names a merged-away ID (live,
   * 2026-12-29). A `.search` filter goes on as well, since it also sets the order.
   */
  private async listManyWorks(
    params: SearchParams,
    workIds: readonly string[],
    ctx: Context,
  ): Promise<SearchResult> {
    const timeLeft = countdown(params.deadlineMs ?? FALLBACK_DEADLINE_MS);
    const batches = Array.from({ length: Math.ceil(workIds.length / MAX_FILTER_VALUES) }, (_, n) =>
      workIds.slice(n * MAX_FILTER_VALUES, (n + 1) * MAX_FILTER_VALUES),
    );
    const matches = hasEntries(params.filters)
      ? await Promise.all(
          batches.map((batch) =>
            this.search(
              {
                ...params,
                workIds: batch,
                cursor: undefined,
                deadlineMs: timeLeft(),
                perPage: MAX_FILTER_VALUES,
                select: ['id'],
                sort: undefined,
              },
              ctx,
            ),
          ),
        )
      : [];
    const listed =
      matches.length === 0
        ? workIds
        : matches.flatMap(({ results }) =>
            results.map(({ id }) => id.replace(OPENALEX_ID_PREFIX, '')),
          );

    /** The page, with what the requests that applied the filters said of them. */
    const withMatchMeta = (page: SearchResult): SearchResult => {
      const mergedIds = page.meta.merged_ids ?? matches[0]?.meta.merged_ids;
      return {
        ...page,
        meta: {
          ...page.meta,
          ...(mergedIds && { merged_ids: mergedIds }),
          ...(matches.some(({ meta }) => meta.timed_out) && { timed_out: true as const }),
        },
      };
    };
    const listFew = (few: readonly string[]) =>
      this.search({ ...params, workIds: few, deadlineMs: timeLeft() }, ctx);

    if (listed.length <= MAX_FILTER_VALUES) {
      // With no work left, one batch gives the empty page, and checks `sort` and `select`.
      return withMatchMeta(await listFew(listed.length > 0 ? listed : (batches[0] ?? [])));
    }

    try {
      return withMatchMeta(
        readPage(await this.runWorksQuery(params, listed, ctx, timeLeft), params),
      );
    } catch (error) {
      // A query object's refusals name its own columns. The works list refuses the same `sort` or
      // `select`, at no charge, in the words the caller gets from every other list.
      if (
        error instanceof McpError &&
        (error.code === JsonRpcErrorCode.InvalidParams || error.code === JsonRpcErrorCode.Forbidden)
      ) {
        await listFew(listed.slice(0, MAX_FILTER_VALUES));
      }
      throw error;
    }
  }

  /** One page of `workIds` in the caller's sort, `select`, and works view, as a query object. */
  private async runWorksQuery(
    params: SearchParams,
    workIds: readonly string[],
    ctx: Context,
    timeLeft: () => number,
  ): Promise<UpstreamPage> {
    const { corpus, cursor, includeParts, includePulled, perPage } = params;
    const searches = Object.fromEntries(
      Object.entries(params.filters ?? {}).filter(([key]) => isFreeTextSearchKey(key)),
    );
    const oqo: QueryObject = hasEntries(searches)
      ? await translateToQueryObject(
          this.client,
          { corpus, entityType: 'works', filter: buildSearchFilter('works', searches) },
          ctx,
          { deadlineMs: timeLeft() },
        )
      : { get_rows: 'works', ...(corpus && { corpus }) };
    const select = resolveSelect('works', params.select);
    const sort = normalizeSort(params.sort);

    return (await runQueryObject(
      this.client,
      {
        oqo: {
          ...oqo,
          filter_rows: [
            ...(oqo.filter_rows ?? []),
            {
              join: 'or',
              filters: workIds.map((value) => ({ column_id: 'ids.openalex', value })),
            },
          ],
        },
        params: {
          ...worksViewParams({ includeParts, includePulled }),
          cursor: cursor ?? '*',
          per_page: String(perPage ?? 25),
        },
        view: { ...(select && { select: select.join(',') }), ...(sort && { sort }) },
      },
      ctx,
      { deadlineMs: timeLeft() },
    )) as UpstreamPage;
  }

  /**
   * Look a work up by arXiv ID (gh #137). OpenAlex has no arXiv-ID path, so it takes up to three
   * requests:
   *
   * 1. `/works/doi:10.48550/arXiv.<id>`, the DOI arXiv registers for every article — unbilled.
   *    A failure other than a 404 is thrown as any by-ID lookup's is.
   * 2. On that 404, one list request for works with a location at the arXiv landing page, billed
   *    as a list request. A row counts only when the location at that page is arXiv's own
   *    (`ARXIV_SOURCE_ID`): a repository record can carry the same URL on an unrelated work.
   * 3. On one counted row, that work by ID with the caller's `select` — unbilled, and a
   *    singleton, so its author arrays run to 5,000 rather than a list record's 100.
   *
   * Steps 2 and 3 get what is left of `FALLBACK_DEADLINE_MS` from the start of step 1, and of
   * `params.deadlineMs` when the caller set one. The landing-page lookup reads again an ID whose
   * DOI already missed, so none of its failures turns that miss into an outage: no counted row,
   * two or more (`data.candidates`), a transient failure, a spent budget, or no time left
   * (`data.fallbackFailedReason`) all fail as `entity_not_found`. A request OpenAlex refused
   * (400, 401, 403, …) is thrown as classified — the server built it — as are a caller
   * cancellation and any failure of step 3, whose work the list already found.
   */
  private async workByArxivId(
    arxiv: ArxivId,
    params: SearchParams,
    ctx: Context,
  ): Promise<SearchResult> {
    const timeLeft = countdown(
      Math.min(FALLBACK_DEADLINE_MS, params.deadlineMs ?? Number.POSITIVE_INFINITY),
    );
    const select = resolveSelect('works', params.select);
    const selectParams = select ? { select: select.join(',') } : {};
    const doi = arxivDoi(arxiv.id);
    const found = (record: EntityRecord, via: ArxivResolution['via']): SearchResult => ({
      meta: { count: 1, per_page: 1, next_cursor: null },
      results: normalizeEntityRecords([record], authorListShape('works', params.select)),
      arxiv: {
        arxivId: arxiv.id,
        ...(arxiv.version !== undefined && { droppedVersion: arxiv.version }),
        via,
      },
    });

    try {
      const record = await this.client.request(byIdPath('works', `doi:${doi}`), selectParams, ctx, {
        deadlineMs: params.deadlineMs,
      });
      return found(record as EntityRecord, 'doi');
    } catch (error) {
      if (!(error instanceof McpError && error.code === JsonRpcErrorCode.NotFound)) throw error;
    }

    const urls = arxivLandingPageUrls(arxiv.id);
    const [, page] = urls;
    const miss = (detail: string, data: Record<string, unknown> = {}, cause?: unknown) =>
      notFound(
        `No work in OpenAlex carries the DOI ${doi}, and ${detail}`,
        { reason: 'entity_not_found', path: '/works', arxivId: arxiv.id, ...data },
        cause === undefined ? undefined : { cause },
      );
    const failedLookup = (fallbackFailedReason: string, cause?: unknown) => {
      ctx.log.notice('arXiv landing-page lookup failed upstream', {
        arxivId: arxiv.id,
        reason: fallbackFailedReason,
      });
      return miss(
        `the landing-page lookup that finds a work without it failed upstream (${fallbackFailedReason}).`,
        {
          fallbackFailedReason,
          recovery: {
            hint:
              fallbackFailedReason === BUDGET_EXHAUSTED_REASON
                ? ARXIV_BUDGET_EXHAUSTED_HINT
                : ARXIV_FALLBACK_FAILED_HINT,
          },
        },
        cause,
      );
    };

    let body: unknown;
    try {
      body = await this.client.request(
        '/works',
        {
          filter: `locations.landing_page_url:${urls.join('|')}`,
          select: 'id,locations',
          per_page: String(ARXIV_LANDING_PAGE_ROWS),
          // A list's default view leaves pulled works out; the ID lookup this stands in for does not.
          include_pulled: 'true',
        },
        ctx,
        { deadlineMs: timeLeft() },
      );
    } catch (error) {
      const reason = landingPageFailureReason(error, ctx.signal);
      if (reason === undefined) throw error;
      throw failedLookup(reason, error);
    }

    const rows = isRecord(body) && Array.isArray(body.results) ? body.results : undefined;
    if (rows === undefined) throw failedLookup('upstream_unavailable');
    const candidates = rows.flatMap((row) => arxivLandingWorkId(row, urls) ?? []);
    const [candidate] = candidates;
    if (candidate === undefined) {
      // A stopped list without the work does not show that OpenAlex lacks it.
      if (isRecord(body) && isRecord(body.meta) && timedOut(body.meta)) {
        throw failedLookup('upstream_timeout');
      }
      throw miss(`none has an arXiv location at its landing page ${page}.`);
    }
    if (candidates.length > 1) {
      throw miss(
        `${candidates.length} works have an arXiv location at its landing page ${page}: ${candidates.join(', ')}.`,
        { candidates, recovery: { hint: ARXIV_CANDIDATES_HINT } },
      );
    }

    const record = await this.client.request(byIdPath('works', candidate), selectParams, ctx, {
      deadlineMs: timeLeft(),
    });
    return found(record as EntityRecord, 'landing_page');
  }

  /**
   * Group-by aggregation over one field, or up to three nested ones. Asked for `measures`, a
   * `minCount`, or a median or percent ranking, it runs OpenAlex's query object; otherwise a
   * `group_by` request, which has none of them.
   */
  async analyze(params: AnalyzeParams, ctx: Context): Promise<AnalyzeResult> {
    const filter = hasEntries(params.filters)
      ? buildSearchFilter(params.entityType, params.filters)
      : undefined;
    const view = worksViewParams(params);
    if (usesQueryObject(params)) {
      return analyzeWithMeasures(this.client, params, { filter, view }, ctx, {
        deadlineMs: FALLBACK_DEADLINE_MS,
      });
    }

    const fields = parseGroupBy(params.groupBy, params.includeUnknown === true);
    const queryParams: Record<string, string> = {
      group_by: groupByParam(fields),
      ...(filter !== undefined && { filter }),
      ...view,
    };

    if (params.perPage !== undefined) {
      queryParams.per_page = String(params.perPage);
    }

    const order = resolveGroupOrder(fields, params);
    switch (order.kind) {
      case 'count':
        break;
      case 'key_walk':
        queryParams.cursor = order.cursor;
        break;
      case 'key_sort':
        queryParams.sort = 'key:asc';
        break;
      case 'rank':
        queryParams.sort = order.sort;
        break;
      default:
        order satisfies never;
    }
    const metricName = order.kind === 'rank' ? order.metricName : undefined;

    const path = `/${params.entityType}`;
    const fitted = this.fitFilter(path, queryParams, params.entityType, params.filters);
    const data = (await this.client.request(path, queryParams, ctx)) as {
      meta: {
        count: number;
        next_cursor?: string | null;
        merged_ids?: unknown;
        timed_out?: unknown;
      };
      group_by?: AnalyzeResult['groups'] | undefined;
    };

    // No `group_by` key at all is OpenAlex's plain *list* shape — the aggregation never ran.
    // Defaulting it to `[]` reported a successful aggregation of nothing, which a caller reads
    // as "the filters matched no groups". A present-but-empty array is that honest answer and
    // passes through.
    if (data.group_by === undefined) {
      throw serviceUnavailable(
        `OpenAlex returned no group_by aggregation for ${path} (group_by=${params.groupBy})`,
        { path, reason: 'upstream_missing_group_by' },
      );
    }

    // A ranking OpenAlex ignored leaves its groups without a metric for the tool to disclose.
    const lifted =
      metricName !== undefined && carriesStatistic(data.group_by, metricName)
        ? metricName
        : undefined;
    return {
      meta: {
        count: data.meta.count,
        // Upstream `meta.groups_count` always means top-level groups on this page; deriving it from
        // `data.group_by.length` keeps it aligned even if upstream sends a mismatched or null count.
        groups_count: data.group_by.length,
        next_cursor: data.meta.next_cursor ?? null,
        ...mergedIdsMeta(data.meta.merged_ids),
        ...(timedOut(data.meta) && { timed_out: true as const }),
      },
      groups: data.group_by.map((group) => normalizeGroup(group, fields, 0, lifted)),
      ...fitted,
    };
  }

  /**
   * Resolve an identifier to the entities it addresses, shaped as autocomplete matches — one
   * lookup per entity type in `identifier.entityTypes`, run in parallel, with the records found
   * returned in that order.
   *
   * Autocomplete matches on `display_name` and the external-ID URL, so whether an identifier
   * resolves through it depends on scheme, bare-vs-URL form, and entity type — a bare ORCID or
   * a funder's own OpenAlex ID find nothing, while the identical query on works succeeds. This
   * path goes to `/{entity_type}/{id}` instead, where every accepted shape resolves or does not,
   * with no in-between.
   *
   * A miss returns no results rather than throwing. Autocomplete answers an unmatched query with
   * an empty list, and routing identifiers through here is meant to make them behave *more* like
   * the front door, not to hand one class of query a hard failure the rest never sees.
   *
   * A lookup that fails for any other reason drops only its own type, named in
   * `failedEntityTypes`, while another type returned a record. With no record to return, or once
   * the caller has cancelled, the failure is thrown instead — an empty or partial answer there
   * would claim records do not exist when the lookup for them never finished.
   *
   * `nameSearch` is the autocomplete to run when every lookup finds nothing — for a query that
   * may be a name rather than an ID (`ResolvedIdentifier.mayBeName`). It runs only on that miss,
   * so an ID that resolves still costs its one request, and only within what is left of
   * `FALLBACK_DEADLINE_MS` from the start of this call (see `nameSearchAfterMiss`).
   *
   * An arXiv ID's lookup reports how it reached its work as `arxiv`, and a miss past the plain one
   * — several candidate works, or a failed landing-page lookup — as `arxivMiss`.
   *
   * `query` is the text `identifier` was read from, as the caller wrote it. The lookups are sent
   * that spelling, which `search()` normalizes back to `identifier.id`, so a lookup that refuses
   * the identifier quotes what the caller sent.
   */
  async resolveIdentifier(
    identifier: ResolvedIdentifier,
    ctx: Context,
    nameSearch?: AutocompleteParams,
    query: string = identifier.id,
  ): Promise<IdentifierResolution> {
    const timeLeft = countdown(FALLBACK_DEADLINE_MS);
    const settled = await Promise.allSettled(
      identifier.entityTypes.map((entityType) => this.search({ entityType, id: query }, ctx)),
    );

    const results: AutocompleteRecord[] = [];
    const failed: { entityType: EntityType; error: unknown }[] = [];
    let arxiv: ArxivResolution | undefined;
    let arxivMiss: IdentifierResolution['arxivMiss'];
    settled.forEach((outcome, index) => {
      const entityType = identifier.entityTypes[index] as EntityType;
      if (outcome.status === 'fulfilled') {
        const [record] = outcome.value.results;
        if (record) results.push(toAutocompleteRecord(entityType, record));
        arxiv ??= outcome.value.arxiv;
      } else if (
        outcome.reason instanceof McpError &&
        outcome.reason.code === JsonRpcErrorCode.NotFound
      ) {
        ctx.log.debug('Identifier resolved to no entity', {
          identifier: identifier.id,
          entityType,
        });
        arxivMiss ??= arxivMissDetail(outcome.reason);
      } else {
        failed.push({ entityType, error: outcome.reason });
      }
    });

    const [firstFailure] = failed;
    if (firstFailure && (results.length === 0 || ctx.signal.aborted)) throw firstFailure.error;
    if (results.length === 0 && nameSearch) {
      return this.nameSearchAfterMiss(nameSearch, timeLeft(), ctx);
    }
    return {
      results,
      ...(arxiv && { arxiv }),
      ...(arxivMiss && { arxivMiss }),
      ...(failed.length > 0 ? { failedEntityTypes: failed.map((f) => f.entityType) } : {}),
    };
  }

  /**
   * The name search an identifier lookup falls back to after finding nothing, bounded by the
   * `remainingMs` the lookup left of the call's deadline. It is a best-effort second reading of
   * the query, so a passing upstream failure — a timeout, the deadline running out, a query
   * stopped as too slow, an outage, a burst throttle — comes back as `nameFallback.failedReason` for the caller to see, beside
   * the lookup's own true miss. A caller cancellation, a request upstream rejected, a spent
   * budget, and anything unclassified are thrown: none of them is cured by calling again, and an
   * answer in their place would hide the error the caller needs to act on.
   */
  private async nameSearchAfterMiss(
    params: AutocompleteParams,
    remainingMs: number,
    ctx: Context,
  ): Promise<IdentifierResolution> {
    if (remainingMs <= 0) {
      return { results: [], nameFallback: { failedReason: 'upstream_timeout' } };
    }
    try {
      const matches = await this.autocomplete(params, ctx, remainingMs);
      return { ...matches, nameFallback: {} };
    } catch (error) {
      const reason = error instanceof McpError ? passingFailureReason(error) : undefined;
      if (ctx.signal.aborted || reason === undefined) throw error;
      ctx.log.notice('Name search after an identifier miss failed upstream', {
        query: params.query,
        reason,
      });
      return { results: [], nameFallback: { failedReason: reason } };
    }
  }

  /**
   * Autocomplete name resolution. `deadlineMs` bounds every request the search takes, retries
   * included (see `request`). Without it the first request waits as long as OpenAlex asks, and the
   * second gets what is left of `FALLBACK_DEADLINE_MS`.
   *
   * OpenAlex leaves pulled works (retracted, withdrawn, or removed) out of a name search by default
   * and marks none on a row, so a search that can list works asks for them, then runs
   * `markPulledWorks()` on what came back. A short name with no entity type lists no works, and
   * goes to `searchShortName()` instead, so no search takes more than two requests.
   */
  async autocomplete(
    params: AutocompleteParams,
    ctx: Context,
    deadlineMs?: number,
  ): Promise<AutocompleteResult> {
    const timeLeft = countdown(deadlineMs ?? FALLBACK_DEADLINE_MS);
    const path = params.entityType ? `/autocomplete/${params.entityType}` : '/autocomplete';

    const queryParams: Record<string, string> = {
      q: params.query,
    };
    if (params.entityType === undefined || params.entityType === 'works') {
      queryParams.include_pulled = 'true';
    }
    if (params.entityType === undefined && isShortName(params.query)) {
      return this.searchShortName(queryParams, params.query, ctx, deadlineMs);
    }

    // Filters come only with an entity type (`AutocompleteParams`), translated as a search's are.
    let fitted: FilterFit = {};
    if (params.entityType && hasEntries(params.filters)) {
      queryParams.filter = buildSearchFilter(params.entityType, params.filters);
      fitted = this.fitFilter(path, queryParams, params.entityType, params.filters);
    }

    const data = (await this.client.request(path, queryParams, ctx, { deadlineMs })) as {
      results: AutocompleteRow[];
    };

    const results = params.entityType
      ? typedMatches(data.results)
      : crossTypeMatches(data.results, params.query);
    return {
      ...(await this.markPulledWorks(results, ctx, timeLeft())),
      ...fitted,
    };
  }

  /**
   * A cross-type search for a short name, which OpenAlex takes to only some of the types
   * (`isShortName`), with a source lookup sent beside it for the journal the name may stand for.
   * The lookup only adds to the search: when the search fails, the call fails at once, and a lookup
   * still in flight is ended.
   */
  private async searchShortName(
    queryParams: Record<string, string>,
    query: string,
    ctx: Context,
    deadlineMs: number | undefined,
  ): Promise<AutocompleteResult> {
    const searchFailed = new AbortController();
    const [search, lookup] = await Promise.allSettled([
      this.client
        .request('/autocomplete', queryParams, ctx, { deadlineMs })
        .catch((error: unknown) => {
          searchFailed.abort();
          throw error;
        }),
      this.secondLookup('/autocomplete/sources', { q: query }, ctx, {
        deadlineMs,
        signal: searchFailed.signal,
      }),
    ]);
    if (search.status === 'rejected') throw search.reason;
    if (lookup.status === 'rejected') throw lookup.reason;

    const results = crossTypeMatches(
      (search.value as { results: AutocompleteRow[] }).results,
      query,
    );
    if ('failedReason' in lookup.value) {
      return { results, shortName: { failedReason: lookup.value.failedReason, sourceMatches: 0 } };
    }
    const listed = new Set(results.map((r) => r.id));
    const sources = bestSourceMatches(lookup.value.rows);
    return {
      results: [...results, ...sources.filter((r) => !listed.has(r.id))],
      shortName: { sourceMatches: sources.length },
    };
  }

  /**
   * Mark the pulled works among a name search's rows, by asking autocomplete for those works again
   * under `is_pulled:true`. It is free, where a works list is billed. The request carries no `q`,
   * which OpenAlex's docs call required and its API does not: beside a `q` holding an identifier
   * OpenAlex ignores `filter`, and would return a sound work as pulled.
   */
  private async markPulledWorks(
    results: AutocompleteRecord[],
    ctx: Context,
    deadlineMs: number,
  ): Promise<AutocompleteResult> {
    const workIds = results.flatMap(({ id }) => OPENALEX_WORK_URL.exec(id)?.[1] ?? []);
    if (workIds.length === 0) return { results };

    const check = await this.secondLookup(
      '/autocomplete/works',
      { filter: `is_pulled:true,openalex:${workIds.join('|')}` },
      ctx,
      { deadlineMs },
    );
    if ('failedReason' in check) return { results, pulledCheckFailedReason: check.failedReason };
    const pulled = new Set(check.rows.map((row) => row.id));
    return { results: results.map((r) => (pulled.has(r.id) ? { ...r, is_pulled: true } : r)) };
  }

  /**
   * A name search's second request, for what its own rows leave out. It never sinks the search: a
   * failure, whatever it is, comes back as its reason for the caller to disclose. Nor does it hold
   * the rows back for long: it gets `SECOND_LOOKUP_DEADLINE_MS`, or what is left of the call's
   * deadline when that is less. Only a cancellation is thrown, the caller's or `options.signal`'s.
   */
  private async secondLookup(
    path: string,
    params: Record<string, string>,
    ctx: Context,
    options: RequestOptions,
  ): Promise<{ rows: AutocompleteRow[] } | { failedReason: string }> {
    try {
      const body = await this.client.request(path, params, ctx, {
        ...options,
        deadlineMs: Math.min(
          options.deadlineMs ?? SECOND_LOOKUP_DEADLINE_MS,
          SECOND_LOOKUP_DEADLINE_MS,
        ),
      });
      if (isRecord(body) && Array.isArray(body.results)) return { rows: body.results };
      throw serviceUnavailable(`OpenAlex returned no results list for ${path}`, {
        path,
        reason: 'upstream_unavailable',
      });
    } catch (error) {
      if (ctx.signal.aborted || options.signal?.aborted) throw error;
      const reason = error instanceof McpError ? error.data?.reason : undefined;
      const failedReason = typeof reason === 'string' ? reason : 'upstream_unavailable';
      ctx.log.notice('Second lookup of a name search failed upstream', {
        path,
        reason: failedReason,
      });
      return { failedReason };
    }
  }

  /** Check references as printed, in one billed list: see `checkReferences()`. */
  checkReferences(references: readonly string[], ctx: Context): Promise<ReferenceCheck> {
    return checkReferences(this.client, references, ctx);
  }

  /** A work's printed reference list, free: see `readReferenceList()`. */
  referenceList(
    workId: string,
    ctx: Context,
    options: WorkLinksRequestOptions,
  ): Promise<ReferenceList> {
    return readReferenceList(this.client, workId, ctx, options);
  }

  /** The works that review a work, for `search()` to list as `workIds`: see `readReviews()`. */
  reviews(workId: string, ctx: Context, options: WorkLinksRequestOptions): Promise<WorkReviews> {
    return readReviews(this.client, workId, ctx, options);
  }
}

let _service: OpenAlexService | undefined;

export function initOpenAlexService(): void {
  _service = new OpenAlexService();
}

export function getOpenAlexService(): OpenAlexService {
  if (!_service)
    throw new Error('OpenAlexService not initialized — call initOpenAlexService() in setup()');
  return _service;
}
