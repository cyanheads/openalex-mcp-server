/**
 * @fileoverview A filter value in the form OpenAlex reads: country and `language` values
 * converted to the codes OpenAlex stores; an ORCID, ROR, DOI, or PubMed URL in the one spelling
 * its key matches, and a bare ROR as that URL; a value with spaces or a comma on a key OpenAlex
 * matches as whole text — a name, city, region, raw affiliation string, raw work type, award number
 * or scheme, award investigator's country, or `biblio` field — double-quoted, so its spaces and
 * commas stay part of it, as is a value with a comma on an award investigator's name or institution;
 * and the AND operator — a `+`, or on a key where words mean AND, a space between them — sent as the
 * AND it spells. Values that are text rather than filter syntax keep their `+` literal: free-text search
 * phrases, DOIs, dates, URLs, exactly matched names, `biblio` fields, award numbers and schemes,
 * and any value the caller wrapped in quotes. A value that puts an AND operator beside a `|` (OR)
 * fails, since OpenAlex splits on `|` first and drops every alternative that ANDs more than one
 * value. A value sent double-quoted fails when a `"` of its own would end the quoted phrase early
 * and let the text after it parse as further filter clauses. On a numeric key, a `|` alternative
 * written `>=N`, `<=N`, or `a..b` goes out as the hyphen range OpenAlex reads (`N-`, `-N`, `a-b`),
 * and a range it cannot read — a negative bound, a reversed range, a negated comparison or open
 * range on a key that takes none — fails. A Wikidata ID goes out in every spelling its key stores,
 * unless a list is too long for that, and a `doi_starts_with` value in the one form OpenAlex reads
 * as a prefix, a list of prefixes failing. A leading `!` is sent against the text it negates.
 * @module services/openalex/filter-values
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';

import {
  type IdentifierUrl,
  isBareRor,
  readIdentifierUrl,
  readWikidataId,
} from './identifier-url.js';
import isoCodes from './iso-codes.json' with { type: 'json' };

/**
 * Lookups from the bundled ISO 3166-1 / ISO 639-2 table (`scripts/generate-iso-codes.ts`).
 * Maps rather than the JSON objects, so a segment such as `constructor` or `__proto__` reads as
 * no entry instead of an inherited member.
 */
const COUNTRY_BY_ALPHA3 = new Map(Object.entries(isoCodes.countries.alpha3));
const COUNTRY_BY_NUMERIC = new Map(Object.entries(isoCodes.countries.numeric));
const COUNTRY_BY_NAME = new Map(Object.entries(isoCodes.countries.names));
const LANGUAGE_BY_ALPHA3 = new Map(Object.entries(isoCodes.languages.alpha3));
const LANGUAGE_BY_NAME = new Map(Object.entries(isoCodes.languages.names));

const TWO_LETTERS = /^[A-Za-z]{2}$/;
const THREE_LETTERS = /^[A-Za-z]{3}$/;

/** The most of a caller's text an error message quotes; the error's `data` keeps it whole. */
const ECHO_MAX_CHARS = 200;

/**
 * Caller text as an error message quotes it: JSON-encoded, so a line break stays escaped, and
 * capped, so caller-sized text cannot bloat the message.
 */
export function quoteCallerText(text: string): string {
  return JSON.stringify(text.length > ECHO_MAX_CHARS ? `${text.slice(0, ECHO_MAX_CHARS)}…` : text);
}

/** Parse native clauses without splitting quoted commas or colons inside a value. */
export function parseNativeFilters(input: string): Record<string, string> {
  const filters: Record<string, string> = Object.create(null);
  let quoted = false;
  let start = 0;
  let colon = -1;
  for (let index = 0; index <= input.length; index++) {
    const char = input[index];
    if (char === '"') quoted = !quoted;
    if (char === ':' && colon === -1 && !quoted) colon = index;
    if (index !== input.length && (char !== ',' || quoted)) continue;
    if (quoted) {
      throw validationError(
        'Native filter string has unmatched double quotes. Pair the quotes, or pass filters as a record object with one key per field.',
        {
          reason: 'invalid_filter_string',
          recovery: {
            hint: 'Pass filters as a record object with one key per field, and pair any double quotes in search phrases.',
          },
        },
      );
    }
    const key = input.slice(start, colon === -1 ? start : colon).trim();
    if (colon < start || key.length === 0) {
      throw validationError(
        'Each native filter clause needs a nonempty key followed by a colon. Pass filters as a record object with one key per field.',
        {
          reason: 'invalid_filter_string',
          recovery: {
            hint: 'Pass filters as a record object with one key per field, and pair any double quotes in search phrases.',
          },
        },
      );
    }
    if (Object.hasOwn(filters, key)) {
      throw validationError(
        'Native filter string repeats a key. A filters record object holds one key per field; combine alternatives with "|", or run separate calls.',
        {
          reason: 'duplicate_filter_string_key',
          filterKey: key,
          recovery: {
            hint: 'A filters record object holds one key per field; combine alternatives with "|", or run separate calls.',
          },
        },
      );
    }
    filters[key] = input.slice(colon + 1, index);
    start = index + 1;
    colon = -1;
  }
  return filters;
}

function hasUnpairedQuote(value: string): boolean {
  let quoted = false;
  for (let index = value.indexOf('"'); index !== -1; index = value.indexOf('"', index + 1))
    quoted = !quoted;
  return quoted;
}

/** Reject an unpaired quote only on values that remain unquoted on the upstream wire. */
function assertPairedQuotes(key: string, value: string): void {
  if (hasUnpairedQuote(value)) {
    throw validationError(
      `Filter ${quoteCallerText(key)} value has an unmatched double quote. Pair double quotes used for a search phrase, or remove the stray quote.`,
      { reason: 'unmatched_quote_in_filter_value', filterKey: key },
    );
  }
}

/**
 * Reject a double-quoted value, `sent` exactly as the clause sends it, when a `"` sits inside its
 * outer pair (a leading `!` aside). OpenAlex ends a quoted phrase at the next `"` with no escape
 * for one inside, so an interior quote closes the phrase early and the text after it reads as
 * further filter clauses. Checking the value as sent, after any wrapping, is what catches a
 * caller's quote pair the wrap encloses (`"cats, dogs" ` goes out as `""cats, dogs" "`). A
 * whole-text value the server quotes is checked by `assertPhraseHoldsQuotes()` instead. Runs before
 * any request.
 */
function assertNoInteriorQuote(key: string, sent: string): void {
  const trimmed = sent.trim();
  const body = trimmed.startsWith('!') ? trimmed.slice(1) : trimmed;
  const inner =
    body.length >= 2 && body.startsWith('"') && body.endsWith('"') ? body.slice(1, -1) : body;
  if (inner.includes('"')) {
    throw validationError(
      `Filter ${quoteCallerText(key)} value is sent to OpenAlex as a quoted phrase and cannot contain a double quote of its own. Remove the double quote from the value.`,
      { reason: 'quote_in_filter_value', filterKey: key },
    );
  }
}

/**
 * Reject a whole-text `phrase` about to be wrapped in double quotes when its own quotes would end
 * the wrap early. OpenAlex matches a stored value that holds quotes (`["Preventieprogramma 4"]`)
 * inside the outer pair, but splits clauses on every comma outside a quote pair, counting the
 * value's own quotes. So they must come in pairs, with no comma between an opening one and its
 * closing one: inside the outer pair, that comma is outside quotes. In a `|` list OpenAlex strips
 * the quotes at an alternative's edges and matches nothing, so a list holds none. Runs before any
 * request.
 */
function assertPhraseHoldsQuotes(key: string, phrase: string): void {
  if (!phrase.includes('"')) return;
  let open = false;
  let readable = !phrase.includes('|');
  for (let index = 0; readable && index < phrase.length; index++) {
    const char = phrase[index];
    if (char === '"') open = !open;
    else if (char === ',' && open) readable = false;
  }
  if (readable && !open) return;
  throw validationError(
    `Filter ${quoteCallerText(key)} value is sent to OpenAlex as a quoted phrase, which can hold double quotes of its own only in pairs, with no comma between them, and not in a "|" list. Search one value at a time, or remove the double quotes.`,
    { reason: 'quote_in_filter_value', filterKey: key },
  );
}

/**
 * The key suffixes OpenAlex country-code fields end in, across every entity type — and nothing
 * else: `countries_distinct_count` is a number.
 */
const COUNTRY_KEY_SUFFIXES = ['country_code', 'country_codes', 'countries'];

/** A `.search` segment, at the end of the key or followed by a suffix such as `.exact`. */
const FREE_TEXT_SEARCH_KEY = /\.search(?:\.|$)/;

/**
 * Whether `key` is a free-text search filter — `title.search`, `abstract.search.exact`,
 * `title_abstract_keywords.search`, `semantic.search` — whose value is a phrase rather than
 * filter syntax. `quotedCommaValue()` sends such a value holding a comma double-quoted, so the
 * comma stays part of the phrase, and `upstreamFilterValue()` keeps its `+` literal.
 */
export function isFreeTextSearchKey(key: string): boolean {
  return FREE_TEXT_SEARCH_KEY.test(key);
}

/**
 * Whether a `+` in this (hyphen-normalized) key's value is a literal character, because the value
 * is text rather than filter syntax: a free-text search filter; a DOI filter (`doi`,
 * `doi_starts_with`, `awards.doi`, `ids.doi`), whose values include SICI DOIs such as
 * `10.1002/1097-0142(19940801)74:3+<1030::…>`; a date (every `_date` key), where the `+hh:mm` of
 * a timestamp — which `from_created_date` and `to_updated_date` take, unlike `publication_date` —
 * is its UTC offset; a URL
 * (`primary_location.landing_page_url`), which can carry a `+` of its own — every `_url` key but a
 * `has_` boolean such as `has_pdf_url`; a name matched exactly (`display_name`,
 * `awards.funder_display_name`), such as the keyword `C++` or the funder `Erasmus+`; a `biblio`
 * field, such as the combined issue `1+2`; an award number as its funder deposited it
 * (`awards.funder_award_id`); and an award's one funding scheme (`Biodiversa+`), which leaves an
 * AND nothing to match.
 */
function keepsPlusLiteral(field: string): boolean {
  if (isFreeTextSearchKey(field) || field.startsWith('biblio.')) return true;
  const leaf = field.slice(field.lastIndexOf('.') + 1);
  return (
    leaf === 'doi' ||
    leaf === 'doi_starts_with' ||
    leaf === 'display_name' ||
    leaf === 'funder_display_name' ||
    leaf === 'funder_award_id' ||
    leaf === 'funder_scheme' ||
    leaf.endsWith('_date') ||
    (leaf.endsWith('_url') && !leaf.startsWith('has_'))
  );
}

/**
 * The leaves of the (hyphen-normalized) keys whose values OpenAlex matches as whole text and
 * stores with spaces: names (`display_name`, `awards.funder_display_name`), cities and regions
 * (`geo.city`, `authorships.institutions.geo.region`), raw affiliation strings, award numbers as
 * their funder deposited them (`DE AC02 05CH11231`), and an author's `block_key` (`j priem`).
 * Every `biblio` field (issue `Supplement 1`) and `parsed_longest_name` part is such a key too.
 */
const PHRASE_KEY_LEAVES = new Set([
  'display_name',
  'funder_display_name',
  'funder_award_id',
  'city',
  'region',
  'raw_affiliation_strings',
  'block_key',
]);

/**
 * More (hyphen-normalized) keys OpenAlex matches as whole text, named in full: an award's funding
 * scheme (`Standard Grant`), its lead investigator's country in the funder's own spelling
 * (`United States`, `UNITED STATES`, `USA`), and the type a source gave a work (`Journal Article`).
 */
const PHRASE_KEYS = new Set([
  'funder_scheme',
  'lead_investigator.affiliation.country',
  'best_oa_location.raw_type',
  'locations.raw_type',
  'primary_location.raw_type',
]);

function isPhraseKey(field: string): boolean {
  return (
    field.startsWith('biblio.') ||
    field.startsWith('parsed_longest_name.') ||
    PHRASE_KEYS.has(field) ||
    PHRASE_KEY_LEAVES.has(field.slice(field.lastIndexOf('.') + 1))
  );
}

/**
 * The (hyphen-normalized) name keys OpenAlex matches by word rather than as whole text: an award's
 * lead investigator's names and institution. An unquoted space already asks for every word
 * (`University of California Berkeley`), so only a comma needs the value quoted, which then
 * matches as a phrase: `"University of California, Berkeley"`.
 */
const WORD_MATCHED_NAME_KEYS = new Set([
  'lead_investigator.affiliation.name',
  'lead_investigator.family_name',
  'lead_investigator.given_name',
]);

/** Whether a quoted value of this (hyphen-normalized) key is text, its spaces and `+` no AND. */
function takesQuotedText(field: string): boolean {
  return isPhraseKey(field) || WORD_MATCHED_NAME_KEYS.has(field);
}

/** Whether `value` is already wrapped in double quotes, a leading `!` aside: `!"New York"`. */
function isQuoted(value: string): boolean {
  const body = value.startsWith('!') ? value.slice(1) : value;
  return body.length >= 2 && body.startsWith('"') && body.endsWith('"');
}

/**
 * A filter value with no whitespace between its leading `!` and the text it negates. OpenAlex reads
 * a `!` as negation only against the next character: `type:! article` returns the articles, and
 * `geo.city:"! Boston"` every institution. Any other value is returned as given.
 */
function closedNegation(value: string): string {
  const body = value.trimStart();
  if (!body.startsWith('!')) return value;
  const negated = body.slice(1);
  const text = negated.trimStart();
  return text === negated ? value : `!${text}`;
}

/** The most `|` alternatives OpenAlex reads in one filter value; it refuses a longer list. */
const MAX_ALTERNATIVES = 100;

/**
 * A whole-text key's value double-quoted, so its spaces and commas are text. The quote goes around
 * the whole value: OpenAlex strips it before reading `!` and `|`, so `"!New York"` excludes the
 * city and `"New York|Boston"` matches either.
 *
 * Edge whitespace is kept inside quotes, and both readings of it are real: the stored value can
 * have it (the award scheme `Small Grant ` beside `Small Grant`), or the caller can have typed it by
 * accident. So an alternative with edge whitespace goes out trimmed and as given. OpenAlex trims
 * every alternative of a list but not inside its quotes, so each is then quoted on its own
 * (`"Small Grant"|"Small Grant "`). A list those extra alternatives would take past
 * `MAX_ALTERNATIVES` goes out trimmed, as does one they would take past the URL length OpenAlex
 * reads (`trimmedWholeText()`).
 */
function wholeTextPhrase(key: string, value: string): string {
  const phrase = value.trim();
  assertPhraseHoldsQuotes(key, phrase);
  const trimmed = `"${phrase}"`;
  if (phrase.includes('"')) return trimmed;

  const negation = phrase.startsWith('!') ? '!' : '';
  const alternatives = (negation ? value.trimStart().slice(1) : value).split('|');
  const sent = alternatives.flatMap((alternative) => {
    const text = alternative.trim();
    return text === alternative || text === '' || text === 'null' ? [text] : [text, alternative];
  });
  if (sent.length === alternatives.length || sent.length > MAX_ALTERNATIVES) return trimmed;
  return `"${negation}${sent.join('"|"')}"`;
}

/**
 * A whole-text key's value with no whitespace at the ends of its `|` alternatives, which
 * `wholeTextPhrase()` then sends once each; any other key's value is returned as given.
 */
export function trimmedWholeText(key: string, value: string): string {
  if (!isPhraseKey(key.replaceAll('-', '_'))) return value;
  return value
    .split('|')
    .map((alternative) => alternative.trim())
    .join('|');
}

/**
 * The value as `wholeTextPhrase()` quotes it, when it is a phrase key's and the caller has not
 * quoted it; `undefined` where the key takes no phrase or the value matches the same unquoted: one
 * word with no edge whitespace, or with quotes of its own (`["Sportimpuls"]`). OpenAlex reads an
 * unquoted space as AND, so `geo.city:New York` asks for a city named both `New` and `York` and
 * matches nothing, while `geo.city:"New York"` matches the city. A value with a `+` that means AND
 * is left alone: no single clause ANDs a phrase with another value, quoted or not.
 */
function quotedPhrase(key: string, field: string, value: string): string | undefined {
  if (!isPhraseKey(field)) return;
  const phrase = value.trim();
  if (phrase === '' || isQuoted(phrase)) return;
  if (phrase.includes('+') && !keepsPlusLiteral(field)) return;
  if (!phrase.includes(' ') && (phrase === value || phrase.includes('"'))) return;
  return wholeTextPhrase(key, value);
}

/**
 * A value holding a comma as its clause sends it, or `undefined` where the key takes no phrase
 * and the comma could only read as OpenAlex's clause separator. A free-text search value, a phrase
 * key's, or a word-matched name key's goes out whole and double-quoted, as written — `|` still ORs
 * inside the quotes, a leading `!` still negates the whole value, and a `+` is the literal
 * character, which no clause could AND with a phrase anyway. A phrase key's is quoted as
 * `wholeTextPhrase()` quotes it and a word-matched name key's is trimmed first; one the caller
 * quoted (a leading `!` aside) is sent as written. A `"` inside the outer pair that would end the
 * quoted phrase early fails as `quote_in_filter_value`.
 */
export function quotedCommaValue(key: string, value: string): string | undefined {
  const field = key.replaceAll('-', '_');
  let sent: string;
  if (isFreeTextSearchKey(key)) {
    sent = value.startsWith('"') && value.endsWith('"') ? value : `"${value}"`;
  } else if (takesQuotedText(field)) {
    const closed = closedNegation(value);
    const phrase = closed.trim();
    if (isPhraseKey(field) && !isQuoted(phrase)) return wholeTextPhrase(key, closed);
    sent = isQuoted(phrase) ? phrase : `"${phrase}"`;
  } else {
    return;
  }
  assertNoInteriorQuote(key, sent);
  return sent;
}

/**
 * An OpenAlex collection ID as OpenAlex reads one. It is case-sensitive: `COL_…` is read as a
 * country code, and an ID in another case names another collection.
 */
const COLLECTION_ID = /^col_[A-Za-z0-9]+$/;

/**
 * OpenAlex's public collections of countries, each name before its ID, as every recovery that offers
 * one lists them (`GET /collections?filter=access:public`, 2026-12-29). The income groups are the
 * World Bank's, and the regions the UN's (M49).
 */
export const PUBLIC_COUNTRY_GROUPS =
  'EU27 col_LV29j8URoX, OECD col_WrLDEu2hj4, high income col_2CFt5cQgLh, upper-middle income col_UR9CThUB32, lower-middle income col_GsJkKYB59g, low income col_WXiZS2Kp4u, Africa col_9efrGJ3bc9, Americas col_2oHXPDj8kP, Latin America and the Caribbean col_WzKmMjhM92, Asia col_iHPNsaFk5D, Europe col_fYwE5vyVuM, Oceania col_m5Rvr345BN';

/**
 * The alpha-2 code of the country `text` names by one of its codes or its English name, or undefined
 * when it names none. Two letters are returned as the code they would be, whether or not a country
 * has it.
 */
export function countryCodeOf(text: string): string | undefined {
  if (TWO_LETTERS.test(text)) return text.toUpperCase() === 'UK' ? 'GB' : text.toUpperCase();
  return (
    COUNTRY_BY_ALPHA3.get(text.toUpperCase()) ??
    COUNTRY_BY_NUMERIC.get(text) ??
    COUNTRY_BY_NAME.get(text.toLowerCase())
  );
}

/**
 * One country segment as OpenAlex stores it: an alpha-3 code, numeric code, or English name —
 * ISO's, or the one OpenAlex displays for the country (`Russia`, `Ivory Coast`) — becomes its
 * alpha-2 code, and `UK` becomes `GB` (ISO 3166-1 reserves it for the United Kingdom). Two- and
 * three-letter segments it does not map, `null`, empty segments, and the
 * `countries/DE` path forms are sent as given — stored values include non-ISO two-letter codes
 * (`XK`), MARC three-letter codes (`NYU`), and alpha-3 tags reachable only by path. So is the ID of
 * a collection of countries, even on the three keys that take none, where OpenAlex's own refusal
 * says so: one of them is `country_code` on funders, and a key here is not read by entity type.
 * Anything else cannot be a country code and matches nothing, so it fails here — a segment holding a
 * space included, since a space is part of a name (`South Korea`) and never separates two codes
 * (`DE US`), and the message says so.
 */
function countrySegment(segment: string, key: string): string {
  if (segment === '' || segment === 'null' || segment.includes('/')) return segment;
  if (COLLECTION_ID.test(segment)) return segment;
  if (TWO_LETTERS.test(segment)) return segment.toUpperCase() === 'UK' ? 'GB' : segment;
  if (THREE_LETTERS.test(segment)) return COUNTRY_BY_ALPHA3.get(segment.toUpperCase()) ?? segment;
  const code = countryCodeOf(segment);
  if (code !== undefined) return code;
  const spaced = segment.includes(' ')
    ? ' A space is part of a country name ("South Korea"), never a separator: join codes with "|" for OR or "+" for AND.'
    : '';
  throw validationError(
    `Filter ${quoteCallerText(key)} value ${quoteCallerText(segment)} is not a country code. Country filters take ISO 3166-1 alpha-2 codes such as "DE"; an alpha-3 code ("DEU"), a numeric code ("276"), or an English country name ("Germany") is converted to one, and "null" matches records with no country. The ID of an OpenAlex collection of countries, its case kept ("col_LV29j8URoX" is the EU27), matches any country in it, except on publishers \`country_codes\`, funders \`country_code\`, and awards \`recipient_countries.country_code\`.${spaced}`,
    { reason: 'invalid_country_code', filterKey: key, segment },
  );
}

/**
 * One `language` segment as OpenAlex stores it: an ISO 639-2 code with an ISO 639-1 equivalent
 * becomes that code (`eng` → `en`), and an English language name becomes its code (`English` →
 * `en`). Everything else is sent as given — stored values include three-letter codes with no
 * ISO 639-1 equivalent (`ceb`), regional tags (`zh-cn`), and native names (`中文`) — so no
 * language value is rejected.
 */
function languageSegment(segment: string): string {
  if (TWO_LETTERS.test(segment)) return segment;
  if (THREE_LETTERS.test(segment)) return LANGUAGE_BY_ALPHA3.get(segment.toLowerCase()) ?? segment;
  return LANGUAGE_BY_NAME.get(segment.toLowerCase()) ?? segment;
}

/**
 * Whether `value` puts a `|` beside a `+` that means AND, which no filter value can carry:
 * OpenAlex splits a value on `|` first, and an alternative that ANDs more than one value matches
 * nothing, so `DE|FR+US` answers with the German works alone. A `+` is no AND where
 * `keepsPlusLiteral()`, nor inside a value the caller wrapped in quotes where `takesQuotedText()`,
 * which OpenAlex reads as text split on `|`. Read from the caller's value before any conversion, so
 * `Narnia|FR+US` fails for its operators, not its unknown country.
 */
function mixesOrWithPlus(field: string, value: string): boolean {
  if (!value.includes('|') || !value.includes('+') || keepsPlusLiteral(field)) return false;
  return !(takesQuotedText(field) && isQuoted(value.trim()));
}

/**
 * Whether a `|` alternative of `value` holds a space where a space between words is the AND
 * operator: on an ID or code key, `A1 A2|A3` drops to `A1|A3` (or matches nothing for a code)
 * exactly as `A1+A2|A3` would. Read from the value as converted, where a country or `language`
 * name is already its code: `South Korea|Japan` goes out as `KR|JP`, a multi-word country segment
 * that is no name has failed as `invalid_country_code` (`DE US|FR`), and only a segment sent as
 * given keeps its space — a `language` segment that names no language (`en fr|de`) or a country
 * path form. Never on a phrase key, whose multi-word value is sent wholly double-quoted (its spaces
 * literal), nor on a word-matched name key whose value the caller quoted, nor where
 * `keepsPlusLiteral()`.
 */
function mixesOrWithSpace(field: string, value: string): boolean {
  if (!value.includes('|') || keepsPlusLiteral(field) || isPhraseKey(field)) return false;
  if (WORD_MATCHED_NAME_KEYS.has(field) && isQuoted(value.trim())) return false;
  return value.split('|').some((alternative) => alternative.trim().includes(' '));
}

function mixedAndOrError(key: string) {
  return validationError(
    `Filter ${quoteCallerText(key)} value mixes "|" (OR) with an AND operator — a "+" or a space — which one OpenAlex filter value cannot combine: OpenAlex splits the value on "|" first, and an alternative that ANDs more than one value matches nothing, so that alternative would be dropped without notice.`,
    { reason: 'mixed_and_or_in_filter_value', filterKey: key },
  );
}

/**
 * The (hyphen-normalized) filter keys whose values OpenAlex reads as numbers: every catalog key
 * that answers `>=1` with "must be a number", across all nine entity types. Each is numeric on
 * every type that has it, so the set is not keyed by type.
 */
export const NUMERIC_FILTER_KEYS: ReadonlySet<string> = new Set([
  'amount',
  'amount_usd',
  'apc_list.value',
  'apc_list.value_usd',
  'apc_paid.value',
  'apc_paid.value_usd',
  'apc_prices.price',
  'apc_usd',
  'authors_count',
  'awards_count',
  'child_works_count',
  'citation_normalized_percentile.value',
  'cited_by_count',
  'cited_by_percentile_year.max',
  'cited_by_percentile_year.min',
  'countries_distinct_count',
  'end_year',
  'first_publication_year',
  'funded_outputs_count',
  'fwci',
  'hierarchy_level',
  'institutions_distinct_count',
  'is_high_oa_rate_since_year',
  'is_in_doaj_since_year',
  'last_publication_year',
  'locations_count',
  'oa_flip_year',
  'primary_location.source.summary_stats.2yr_mean_citedness',
  'primary_location.source.summary_stats.h_index',
  'publication_year',
  'referenced_works_count',
  'reviewed_by_count',
  'start_year',
  'sub_awards_count',
  'summary_stats.2yr_mean_citedness',
  'summary_stats.h_index',
  'summary_stats.i10_index',
  'sustainable_development_goals.score',
  'works_count',
  'works_count_with_children',
  'works_count_with_children_and_predecessors',
]);

/**
 * The numeric keys on which OpenAlex answers a negated comparison or open range (`!>50`, `!5-`),
 * each with exactly the records outside it; the others refuse one as "must be a number".
 * `awards_count` is left out: OpenAlex answers it on authors and refuses it on institutions and
 * funders, and a key here is not read by entity type.
 */
const NEGATABLE_RANGE_KEYS: ReadonlySet<string> = new Set([
  'child_works_count',
  'primary_location.source.summary_stats.2yr_mean_citedness',
  'primary_location.source.summary_stats.h_index',
  'reviewed_by_count',
  'sub_awards_count',
]);

/** A range bound OpenAlex reads: digits, optionally a `.` and more digits. */
const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;

/** `digits` without its leading zeros, keeping one digit (`007` → `7`, `0` → `0`). */
function withoutLeadingZeros(digits: string): string {
  let start = 0;
  while (start < digits.length - 1 && digits[start] === '0') start++;
  return digits.slice(start);
}

/**
 * Whether plain decimal `low` is greater than plain decimal `high`, compared exactly: a bound of
 * any length is read digit by digit, never through a float, so `0.30000000000000001..0.3` is
 * reversed and a bound past `Number.MAX_VALUE` still compares.
 */
function isAbove(low: string, high: string): boolean {
  const [lowWhole = '', lowFraction = ''] = low.split('.');
  const [highWhole = '', highFraction = ''] = high.split('.');
  const a = withoutLeadingZeros(lowWhole);
  const b = withoutLeadingZeros(highWhole);
  if (a.length !== b.length) return a.length > b.length;
  if (a !== b) return a > b;
  const width = Math.max(lowFraction.length, highFraction.length);
  return lowFraction.padEnd(width, '0') > highFraction.padEnd(width, '0');
}

const NEGATIVE_BOUND =
  'has a negative bound, which OpenAlex cannot read: "-" is its range separator, so "-5" means at most 5.';
const REVERSED_RANGE =
  'puts its high bound first; OpenAlex answers a reversed range with no records, or negated with every record.';
const NEGATED_OPEN_RANGE =
  'negates a comparison or an open range, which this field does not take; use "!" with an exact value or a closed range.';
const UNREADABLE_RANGE =
  'is not a range OpenAlex reads: each bound is a plain decimal number such as 50 or 1.5.';
const ANDED_RANGE =
  'is not a range OpenAlex reads: one value cannot AND two comparisons; write both bounds as one range, such as "2020..2022".';

/**
 * Why `text` is not a range OpenAlex reads: a `+` ANDing two terms, or a bound that is not a plain
 * decimal. Text holding an `e` gets the second, since its `+` may sign an exponent (`1e+3`).
 */
function unreadableRange(text: string): string {
  return text.includes('+') && !text.includes('e') && !text.includes('E')
    ? ANDED_RANGE
    : UNREADABLE_RANGE;
}

function invalidRangeError(key: string, value: string, alternative: string, why: string) {
  const where = alternative === value ? '' : ` (alternative ${quoteCallerText(alternative)})`;
  return validationError(
    `Filter ${quoteCallerText(key)} value ${quoteCallerText(value)}${where} ${why}`,
    { reason: 'invalid_range_in_filter_value', filterKey: key },
  );
}

/** Why `bound` cannot be a range bound, or undefined when it is a plain decimal. */
function boundProblem(bound: string): string | undefined {
  if (PLAIN_DECIMAL.test(bound)) return;
  return bound.startsWith('-') && PLAIN_DECIMAL.test(bound.slice(1))
    ? NEGATIVE_BOUND
    : unreadableRange(bound);
}

/**
 * One `|` alternative of a numeric key's value as OpenAlex reads it. An alternative written with
 * `>=`, `<=`, or `..` becomes OpenAlex's own inclusive range — `>=N` → `N-`, `<=N` → `-N`,
 * `a..b` → `a-b`, `a..` → `a-`, `..b` → `-b`, `!a..b` → `!a-b` — with the whitespace around its
 * operator and bounds trimmed. Any other alternative goes out byte-for-byte, except three native
 * forms OpenAlex cannot answer truthfully, which fail with the rewritten ones it cannot read: a
 * negated comparison or open range (`!>50`, `!2020-`), refused upstream as "must be a number"
 * except on `NEGATABLE_RANGE_KEYS`, where it goes out; and a reversed range (`2024-2020`),
 * answered with no records — or, negated, with every record.
 * A bound is a plain non-negative decimal: `-` is OpenAlex's range separator, so no form carries
 * a negative bound, and the exponent and AND forms (`>=1e3`, `>=2020+<=2022`) have no range form.
 */
function numericAlternative(key: string, value: string, alternative: string): string {
  const fail = (why: string) => invalidRangeError(key, value, alternative, why);
  let body = alternative.trim();
  const negated = body.startsWith('!');
  if (negated) body = body.slice(1).trim();
  const refusesOpen = negated && !NEGATABLE_RANGE_KEYS.has(key.replaceAll('-', '_'));

  if (!(alternative.includes('>=') || alternative.includes('<=') || alternative.includes('..'))) {
    if (refusesOpen && (body.startsWith('>') || body.startsWith('<')))
      throw fail(NEGATED_OPEN_RANGE);
    const dash = body.indexOf('-');
    if (dash === -1) return alternative;
    const low = body.slice(0, dash);
    const high = body.slice(dash + 1);
    const lowIsBound = PLAIN_DECIMAL.test(low);
    const highIsBound = PLAIN_DECIMAL.test(high);
    if (refusesOpen && ((low === '' && highIsBound) || (high === '' && lowIsBound))) {
      throw fail(NEGATED_OPEN_RANGE);
    }
    if (lowIsBound && highIsBound && isAbove(low, high)) throw fail(REVERSED_RANGE);
    return alternative;
  }

  if (body.startsWith('>=') || body.startsWith('<=')) {
    if (refusesOpen) throw fail(NEGATED_OPEN_RANGE);
    const bound = body.slice(2).trim();
    const problem = boundProblem(bound);
    if (problem) throw fail(problem);
    return `${negated ? '!' : ''}${body.startsWith('>=') ? `${bound}-` : `-${bound}`}`;
  }
  const dots = body.indexOf('..');
  if (dots === -1) throw fail(unreadableRange(body));
  const low = body.slice(0, dots).trim();
  const high = body.slice(dots + 2).trim();
  if (low === '' && high === '') throw fail(UNREADABLE_RANGE);
  const problem = (low && boundProblem(low)) || (high && boundProblem(high));
  if (problem) throw fail(problem);
  if (refusesOpen && (low === '' || high === '')) throw fail(NEGATED_OPEN_RANGE);
  if (low && high && isAbove(low, high)) throw fail(REVERSED_RANGE);
  return `${negated ? '!' : ''}${low}-${high}`;
}

/**
 * The (hyphen-normalized) filter keys OpenAlex matches against one stored spelling of an
 * identifier URL, each with the identifier it holds: any other spelling of the URL gets HTTP 200
 * and matches nothing. A bare ID matches on every key but the `URL_ONLY_ROR_KEYS`, and a ROR on
 * `recipients.ror` in lower case alone, so a bare ROR goes out as its URL on every ROR key here.
 * The keys that read every spelling are left out, so their values go out as given:
 * `pmcid` and `ids.pmcid` on works, `ids.doi` on funders, and `funder.doi`, `funder.ror`,
 * `institution_awarded.ror`, and `lead_investigator.orcid` on awards. So is `awards.doi` on works,
 * which no work holds a value under.
 */
const IDENTIFIER_FILTER_KEYS: ReadonlyMap<string, IdentifierUrl['scheme']> = new Map([
  ['author.orcid', 'orcid'],
  ['authorships.author.orcid', 'orcid'],
  ['authorships.raw_orcid', 'orcid'],
  ['orcid', 'orcid'],
  ['affiliations.institution.ror', 'ror'],
  ['authorships.institutions.ror', 'ror'],
  ['ids.ror', 'ror'],
  ['institutions.ror', 'ror'],
  ['last_known_institutions.ror', 'ror'],
  ['recipients.ror', 'ror'],
  ['ror', 'ror'],
  ['doi', 'doi'],
  ['doi_starts_with', 'doi'],
  ['ids.pmid', 'pmid'],
  ['pmid', 'pmid'],
]);

/**
 * The (hyphen-normalized) ROR keys OpenAlex compares with the whole stored URL, so a bare ID there
 * matches nothing, each with the filter that takes the same entities by OpenAlex ID.
 */
const URL_ONLY_ROR_KEYS: ReadonlyMap<string, string> = new Map([
  ['ids.ror', 'openalex'],
  ['last_known_institutions.ror', 'last_known_institutions.id'],
]);

/**
 * The ROR keys on which a bare ROR stays bare, for a request too long with each written as a URL,
 * which takes 24 more bytes: none; the keys that match a bare ID as they match its URL (`matching`),
 * which changes no result; or `all` of them, `URL_ONLY_ROR_KEYS` included, where a bare ID then
 * matches nothing and `unmatchedRorNotice()` says so.
 */
export type BareRorKeys = 'none' | 'matching' | 'all';

/**
 * One identifier in a filter value: a run free of the `|`, `+`, whitespace, and double quotes
 * around it. A `+` can be a DOI's own character, so it ends no DOI.
 */
const IDENTIFIER_SEGMENT = /[^|+\s"]+/g;
const DOI_SEGMENT = /[^|\s"]+/g;

/** A word a caller joins two values with in place of an operator. */
const BOOLEAN_WORD = /^(?:and|not|or)$/i;

/**
 * One `|` alternative without what follows a `+` or whitespace inside an identifier URL's query
 * string or fragment (`…/wiki/Q390551#See also`, `…/33301246/?term=covid+vaccine`), which no
 * operator there separates from it. `readsUrl` says whether a word is such a URL, and `isValue`
 * whether one is a value of its own, given whether a `+` alone joins it to the URL's search, the
 * part before any `#`: that value ends the URL, as a double quote does. So does a boolean word right
 * before a value (`… OR …/wiki/Q42`), or a `!` that a quote parts from one: dropped, either would
 * leave an AND the caller never asked for.
 */
function withoutUrlTails(
  alternative: string,
  readsUrl: (text: string) => boolean,
  isValue: (text: string, joined: boolean) => boolean,
): string {
  // Words at the even indexes, each separator at the odd one before its word.
  const parts = alternative.split(/([+\s"]+)/);
  const wordAt = (index: number) => {
    const word = parts[index] ?? '';
    return word.startsWith('!') ? word.slice(1) : word;
  };
  let kept = '';
  let insideUrl = false;
  let insideSearch = false;
  const valueAt = (index: number) =>
    isValue(
      wordAt(index),
      insideSearch && !parts[index]?.startsWith('!') && /^\++$/.test(parts[index - 1] ?? ''),
    );
  for (let index = 0; index < parts.length; index += 2) {
    const word = wordAt(index);
    const separator = parts[index - 1] ?? '';
    const endsUrl =
      separator.includes('"') ||
      parts[index] === '!' ||
      valueAt(index) ||
      (BOOLEAN_WORD.test(word) && valueAt(index + 2));
    if (!insideUrl || endsUrl) {
      kept += separator + (parts[index] ?? '');
      insideUrl = /[?#]/.test(word) && readsUrl(word);
      insideSearch = insideUrl;
    }
    if (word.includes('#')) insideSearch = false;
  }
  return kept;
}

/**
 * An identifier key's value with each URL of the key's own `scheme` in the spelling OpenAlex
 * matches: its canonical `https://` URL, or on `doi_starts_with` the bare DOI prefix. On a ROR key a
 * bare ROR goes out as that URL too, unless `bareRors` keeps it bare, and in lower case either way,
 * the case OpenAlex stores and `recipients.ror` matches alone. A leading `!`, the operators, the
 * caller's quotes, and every other segment (a bare ORCID, PMID, or DOI, `null`) stay as given. A
 * lone `doi` is returned whole: OpenAlex reads any spelling there, and only in a `|` list matches
 * the canonical URL and the bare DOI alone. A `doi_starts_with` value goes on to `doiPrefixValue()`.
 */
function identifierValue(
  field: string,
  scheme: IdentifierUrl['scheme'],
  value: string,
  bareRors: BareRorKeys,
): string {
  if (field === 'doi' && !value.includes('|')) return value;
  const keepsBareRor =
    bareRors === 'all' || (bareRors === 'matching' && !URL_ONLY_ROR_KEYS.has(field));
  return value.replace(scheme === 'doi' ? DOI_SEGMENT : IDENTIFIER_SEGMENT, (segment) => {
    const negation = segment.startsWith('!') ? '!' : '';
    const text = segment.slice(negation.length);
    if (scheme === 'ror' && isBareRor(text)) {
      const id = text.toLowerCase();
      return `${negation}${keepsBareRor ? id : `https://ror.org/${id}`}`;
    }
    const link = readIdentifierUrl(text);
    if (link?.scheme !== scheme) return segment;
    if (scheme === 'ror' && isBareRor(link.id)) return `${negation}${link.url.toLowerCase()}`;
    return `${negation}${field === 'doi_starts_with' ? link.id : link.url}`;
  });
}

/**
 * The keys of `filters` holding a bare ROR that matches nothing once `BareRorKeys` `all` keeps it
 * bare.
 */
export function unmatchedRorKeys(filters: Readonly<Record<string, string>>): string[] {
  return Object.entries(filters).flatMap(([key, value]) => {
    if (!URL_ONLY_ROR_KEYS.has(key.replaceAll('-', '_'))) return [];
    const segments = value.match(IDENTIFIER_SEGMENT) ?? [];
    return segments.some((segment) => isBareRor(segment.replace(/^!/, ''))) ? [key] : [];
  });
}

/**
 * What a response says of the `keys` whose bare RORs went out as given because the request had no
 * room for their URLs (`FilterFit`), or undefined when none did. OpenAlex answers it like any other,
 * with none of those organizations found.
 */
export function unmatchedRorNotice(keys: readonly string[] = []): string | undefined {
  const notices = keys.map((key) => {
    const byId = URL_ONLY_ROR_KEYS.get(key.replaceAll('-', '_'));
    return `\`${key}\` matches a ROR only as its \`https://ror.org/\` URL, and with a URL for every bare ROR this request would be longer than OpenAlex accepts, so the bare ones went out as given: they match nothing and, negated, exclude nothing. List fewer RORs, shorten the rest of the request, or list OpenAlex IDs under \`${byId}\`, which take about the room of a bare ROR.`;
  });
  return notices.length > 0 ? notices.join(' ') : undefined;
}

const PREFIXED_PMID = /^PMID:\d+$/i;
/** The space PubMed prints after its prefix (`PMID: 33264556`), which OpenAlex reads as an AND. */
const SPACED_PMID_PREFIX = /\b(PMID:)\s+(?=\d)/gi;
/** A bare PMID, too long to be a year or a small number in a search. */
const BARE_PMID = /^\d{5,}$/;

/**
 * A PMID key's value with each `PMID:` prefix against its number, and each PubMed URL cut at the
 * search it was opened from (`…/33301246/?term=covid+vaccine`). A number a `+` joins to that search
 * is part of it (`?term=covid+19`), while a PMID after whitespace, which a copied URL never holds,
 * after a `#`, or after a `!` is the caller's next one.
 */
function pmidValue(value: string): string {
  const readsUrl = (text: string) => readIdentifierUrl(text)?.scheme === 'pmid';
  const isValue = (text: string, joined: boolean) =>
    readsUrl(text) || PREFIXED_PMID.test(text) || (!joined && BARE_PMID.test(text));
  return value
    .replace(SPACED_PMID_PREFIX, '$1')
    .split('|')
    .map((alternative) => withoutUrlTails(alternative, readsUrl, isValue))
    .join('|');
}

/**
 * A value's `|` alternatives, each trimmed and read through the quotes the caller wrapped the value
 * in, and whether a leading `!`, on either side of those quotes, negates the list.
 */
function readAlternatives(value: string): { alternatives: string[]; negated: boolean } {
  let text = value.trim();
  const outerNegation = text.startsWith('!');
  if (outerNegation) text = text.slice(1).trim();
  if (isQuoted(text)) text = text.slice(1, -1).trim();
  const innerNegation = !outerNegation && text.startsWith('!');
  if (innerNegation) text = text.slice(1);
  return {
    alternatives: text.split('|').map((alternative) => alternative.trim()),
    negated: outerNegation || innerNegation,
  };
}

/**
 * A `doi_starts_with` value, its URLs already bare prefixes, in the form OpenAlex reads as one.
 *
 * - A prefix goes out in lowercase, the case OpenAlex stores every DOI in: `10.5281/ZENODO` matches
 *   nothing.
 * - A lone negated prefix goes out twice, `!10.1038|10.1038`. OpenAlex reads the `!` as part of a
 *   lone prefix and matches nothing, but reads a negated list as prefixes and returns every work
 *   outside them, so a negated list goes out as given. A stray quote in the prefix is refused here,
 *   before it pairs up with its own copy.
 * - A `|` list of prefixes fails: OpenAlex compares each alternative with the whole stored DOI URL,
 *   so no prefix in it matches, beside `null` included. An empty or repeated alternative adds none,
 *   so `10.1038|` is one prefix.
 */
function doiPrefixValue(key: string, value: string): string {
  const prefixes = value.toLowerCase();
  const { alternatives, negated } = readAlternatives(prefixes);
  const given = new Set(alternatives.filter((alternative) => alternative !== ''));
  const [first = ''] = given;
  if (given.size === 1 && alternatives.length > 1) {
    return doiPrefixValue(key, `${negated ? '!' : ''}${first}`);
  }
  if (alternatives.length === 1) {
    if (!negated || first === '' || first === 'null') return prefixes;
    assertPairedQuotes(key, first);
    return `!${first}|${first}`;
  }
  if (negated || given.size === 0) return prefixes;
  throw validationError(
    `Filter ${quoteCallerText(key)} takes one DOI prefix: in a "|" list OpenAlex compares each alternative with the whole DOI, so no prefix in it matches. Run one call per prefix; a list of whole DOIs goes in "doi".`,
    { reason: 'doi_prefix_list_in_filter_value', filterKey: key },
  );
}

/**
 * What precedes the Q-ID in the Wikidata URL of a funder or publisher, most common first. Each
 * record stores one of the four (read off every funder and publisher, 2026-12-15).
 */
const ORGANIZATION_WIKIDATA_SPELLINGS = [
  'https://www.wikidata.org/entity/',
  'https://www.wikidata.org/wiki/',
  'https://wikidata.org/entity/',
  'wikidata.org/wiki/',
];

/**
 * The (hyphen-normalized) filter keys holding a Wikidata URL, each with every spelling OpenAlex
 * stores there. A key matches a record's own spelling alone, so where records differ, one spelling
 * finds only part of them.
 */
const WIKIDATA_FILTER_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['concepts.wikidata', ['https://www.wikidata.org/wiki/']],
  ['ids.wikidata', ORGANIZATION_WIKIDATA_SPELLINGS],
  ['wikidata', ORGANIZATION_WIKIDATA_SPELLINGS],
]);

/**
 * The most Wikidata IDs a negated list is told to put under each of `wikidata` and `ids.wikidata`.
 * With both keys full, 36 nine-digit IDs in four spellings take about 7,000 of the 8,190 bytes
 * OpenAlex reads in a request line, which leaves room for the rest of the call.
 */
const MAX_EXCLUDED_PER_KEY = 18;

/** One term of a Wikidata key's `|` alternative, which ANDs them. */
interface WikidataTerm {
  /** The Q-ID the term names, or undefined when it names none (`null`). */
  item: string | undefined;
  negation: '' | '!';
  /** What stands between the term and the one before it. */
  separator: string;
  /** The term as given, its `!` aside. */
  text: string;
}

/**
 * The terms of one alternative, which a `+`, whitespace, or a double quote separates. A word holding
 * a Q-ID in a form no key reads (`wd:Q42`) is a value all the same, never the text of a URL before it.
 */
function wikidataTerms(alternative: string): WikidataTerm[] {
  // Words at the even indexes, each separator at the odd one before its word.
  const parts = withoutUrlTails(
    alternative,
    (text) => readWikidataId(text) !== undefined,
    (text) => /\bQ\d/i.test(text),
  )
    .replaceAll('"', ' ')
    .split(/([+\s]+)/);
  return parts.flatMap((word, index) => {
    if (index % 2 === 1 || word === '') return [];
    const negation = word.startsWith('!') ? '!' : '';
    const text = word.slice(negation.length);
    return [{ item: readWikidataId(text), negation, separator: parts[index - 1] ?? '', text }];
  });
}

/** A Wikidata key's value, read: what its clause sends, or why no clause can hold it. */
type WikidataRead =
  | { kind: 'sent'; value: string }
  /** Each item in the one spelling given, since the list is too long to carry the others. */
  | { kind: 'sent_as_stored'; value: string; items: number; most: number; negated: boolean }
  | { kind: 'too_many'; items: number; most: number; negated: boolean };

/**
 * Read a Wikidata key's value, each item — a bare `Q…` or any Wikidata URL for one, in the caller's
 * quotes or not — in the spellings the key stores, joined with `|` where it stores more than one. A
 * leading `!` negates them all; an empty alternative adds nothing, as OpenAlex reads it, and any
 * other (`null`) stays as given.
 *
 * A list whose spellings pass `MAX_ALTERNATIVES` goes out with each item as given when each is
 * already written as OpenAlex stores one, its `Q` in either case since OpenAlex matches both, and is
 * too many otherwise. On a key with more than one spelling, a value that ANDs items goes out as
 * given: a record holds one Wikidata URL, so it matches nothing in any spelling. So does a value
 * that names no item, or whose quotes do not pair, which `upstreamFilterValue()` then refuses.
 */
function readWikidataValue(spellings: readonly string[], value: string): WikidataRead {
  const asGiven: WikidataRead = { kind: 'sent', value };
  if (hasUnpairedQuote(value)) return asGiven;
  const alternatives = value
    // One "!" against the ID it negates, wherever a quote or a second "!" stands between them.
    .replace(/(^|[|+\s"])![!\s"]*/g, '$1!')
    .split('|')
    .map(wikidataTerms)
    .filter((terms) => terms.length > 0);
  if (!alternatives.some((terms) => terms.some(({ item }) => item !== undefined))) return asGiven;

  if (spellings.length === 1) {
    const [spelling = ''] = spellings;
    /**
     * A tab or line break between lone IDs is a pasted column, which no operator joins: OpenAlex
     * reads only a space as AND, so it goes out as given and matches nothing.
     */
    const joiner = (separator: string) =>
      alternatives.length === 1 && /[^+ ]/.test(separator) ? separator : '+';
    const sent = alternatives.map((terms) =>
      terms
        .map(({ item, negation, separator, text }, index) => {
          const term = `${negation}${item ? `${spelling}${item}` : text}`;
          return index === 0 ? term : `${joiner(separator)}${term}`;
        })
        .join(''),
    );
    return { kind: 'sent', value: sent.join('|') };
  }

  if (alternatives.some((terms) => terms.length > 1)) return asGiven;
  const terms = alternatives.flat();
  const negated = terms[0]?.negation === '!';
  const items = new Set<string>();
  const sent = new Set<string>();
  let asStored = true;
  for (const { item, text, negation } of terms) {
    // Only a list's first `!` negates it; OpenAlex refuses one after an alternative without it.
    if (item === undefined || (negation && !negated)) {
      sent.add(negated ? text : `${negation}${text}`);
      continue;
    }
    items.add(item);
    asStored &&= spellings.includes(text.slice(0, -item.length));
    for (const spelling of spellings) sent.add(`${spelling}${item}`);
  }
  if (sent.size <= MAX_ALTERNATIVES) {
    return { kind: 'sent', value: `${negated ? '!' : ''}${[...sent].join('|')}` };
  }
  const others = sent.size - items.size * spellings.length;
  const most = Math.max(0, Math.floor((MAX_ALTERNATIVES - others) / spellings.length));
  return asStored
    ? {
        kind: 'sent_as_stored',
        value: terms
          .map(({ text, negation }, index) => (negated && index > 0 ? text : `${negation}${text}`))
          .join('|'),
        items: items.size,
        most,
        negated,
      }
    : { kind: 'too_many', items: items.size, most, negated };
}

/**
 * How to exclude `items` Wikidata IDs, more than one key holds, where separate calls cannot: under
 * both Wikidata keys, and past what those hold, by OpenAlex ID, which takes one `|` value each.
 */
function excludeAcrossKeys(items: number, most: number): string {
  const perKey = Math.min(most, MAX_EXCLUDED_PER_KEY);
  const rest =
    items > perKey * 2
      ? ` The two keys hold ${perKey * 2} of these ${items}: to exclude all ${items}, first match them in calls of at most ${most} IDs, then list the OpenAlex IDs those return under \`openalex\` ("!F1|F2"), up to ${MAX_ALTERNATIVES}.`
      : '';
  return `at most ${perKey} of the IDs under each of \`wikidata\` and \`ids.wikidata\`, which exclude together in one call; separate calls each exclude only their own.${rest}`;
}

/**
 * What a Wikidata key's clause sends, as `readWikidataValue()` reads the value; a `too_many` read
 * fails.
 */
function wikidataValue(key: string, spellings: readonly string[], value: string): string {
  const read = readWikidataValue(spellings, value);
  if (read.kind !== 'too_many') return read.value;
  const { items, most, negated } = read;
  throw validationError(
    `Filter ${quoteCallerText(key)} lists ${items} Wikidata IDs, more than one call can match. OpenAlex stores these URLs in ${spellings.length} spellings and reads at most ${MAX_ALTERNATIVES} "|" values, so this filter takes at most ${most} IDs.`,
    {
      reason: 'too_many_wikidata_ids',
      filterKey: key,
      recovery: {
        hint: negated
          ? `Put ${excludeAcrossKeys(items, most)}`
          : `Split the list into calls of at most ${most} IDs.`,
      },
    },
  );
}

/**
 * What a response says of each Wikidata list in `filters` that went out in the spellings given
 * alone, or undefined when none did. OpenAlex answers it like a complete one, and even a list read
 * off OpenAlex records can miss some: two funders can store one ID in two spellings.
 */
export function storedWikidataListNotice(
  filters: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const notices = Object.entries(filters ?? {}).flatMap(([key, value]) => {
    const spellings = WIKIDATA_FILTER_KEYS.get(key);
    const read = spellings && readWikidataValue(spellings, value);
    if (read?.kind !== 'sent_as_stored') return [];
    const { items, most, negated } = read;
    const verb = negated ? 'excludes' : 'matches';
    return `\`${key}\` lists too many Wikidata URLs to send each in every spelling OpenAlex stores, so it ${verb} only records stored in the spelling given. A URL read off an OpenAlex record ${verb} that record, but not another that stores the same ID in another spelling. ${negated ? `To exclude every spelling, put ${excludeAcrossKeys(items, most)}` : `Calls of at most ${most} IDs match every spelling.`}`;
  });
  return notices.length > 0 ? notices.join(' ') : undefined;
}

/**
 * The value with its key's own conversion applied, before any quoting: each `|` alternative of a
 * numeric key's value as `numericAlternative()` writes it, each identifier URL of an ORCID, ROR,
 * DOI, or PMID key's value, and each bare ROR, as `identifierValue()` writes it, a `doi_starts_with`
 * value as `doiPrefixValue()` does, or each `|`/`+` segment of a country or `language` value
 * converted to its code, a leading `!` and the operators kept. Any other key's value is returned as
 * given, a Wikidata key's included, which `upstreamFilterValue()` has converted by then.
 */
function convertedValue(key: string, field: string, value: string, bareRors: BareRorKeys): string {
  const scheme = IDENTIFIER_FILTER_KEYS.get(field);
  if (scheme !== undefined) {
    const identifiers = identifierValue(field, scheme, value, bareRors);
    return field === 'doi_starts_with' ? doiPrefixValue(key, identifiers) : identifiers;
  }
  if (NUMERIC_FILTER_KEYS.has(field)) {
    return value
      .split('|')
      .map((alternative) => numericAlternative(key, value, alternative))
      .join('|');
  }
  const convert = COUNTRY_KEY_SUFFIXES.some((suffix) => field.endsWith(suffix))
    ? (segment: string) => countrySegment(segment, key)
    : field === 'language'
      ? languageSegment
      : undefined;
  if (convert === undefined) return value;
  return value
    .split(/([|+])/)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      const trimmed = part.trim();
      return trimmed.startsWith('!') ? `!${convert(trimmed.slice(1).trim())}` : convert(trimmed);
    })
    .join('');
}

/**
 * A filter value as its clause sends it. Whitespace after a leading `!` is dropped, except on a
 * free-text search key (`closedNegation()`). A value putting `|` beside an AND operator fails as
 * `mixed_and_or_in_filter_value`: a `+` read from the caller's value (`mixesOrWithPlus()`), or a
 * space on a key where words mean AND, read from the value as converted (`mixesOrWithSpace()`).
 * On a numeric key (`NUMERIC_FILTER_KEYS`), each `|` alternative goes out as
 * `numericAlternative()` writes it, or fails as `invalid_range_in_filter_value`.
 * On an ORCID, ROR, DOI, or PMID key (`IDENTIFIER_FILTER_KEYS`), each identifier URL, and each bare
 * ROR on the keys `bareRors` leaves out, goes out in the spelling the key matches, inside the
 * caller's quotes too, as `identifierValue()` writes it. A `doi_starts_with` list of prefixes fails
 * as `doi_prefix_list_in_filter_value`. On a Wikidata key (`WIKIDATA_FILTER_KEYS`), each item goes
 * out in every spelling the key stores; a list too long for that goes out in the spellings given
 * alone, or fails as `too_many_wikidata_ids`. That, and reading a PMID key's value (`pmidValue()`),
 * runs before the operators are checked, since a `+` or a space in a URL's query string or fragment,
 * or after a `PMID:` prefix, is no operator.
 * On a country key or `language`, each `|`/`+` segment is trimmed and converted on its own, a
 * leading `!` and the operators kept, so a multi-word name is one value (`South Korea|Japan` →
 * `KR|JP`); upstream accepts a hyphenated key spelling, so `country-code` reads as
 * `country_code`. A phrase key's value goes out as `quotedPhrase()` writes it. A value
 * the caller wrapped in quotes goes out as written, its `+` a literal character. Otherwise, unless
 * `keepsPlusLiteral()`, each `+` becomes a space: OpenAlex reads AND only from a decoded space — a
 * raw `+` in the query string, which is what `URLSearchParams` sends for a space — and reads a
 * `%2B` as a literal plus. Any value sent double-quoted is checked for a `"` of its own that would
 * end it early (`assertNoInteriorQuote()`, `assertPhraseHoldsQuotes()`).
 */
export function upstreamFilterValue(
  key: string,
  given: string,
  bareRors: BareRorKeys = 'none',
): string {
  const field = key.replaceAll('-', '_');
  const spellings = WIKIDATA_FILTER_KEYS.get(field);
  let value = isFreeTextSearchKey(field) ? given : closedNegation(given);
  if (spellings !== undefined) value = wikidataValue(key, spellings, value);
  else if (IDENTIFIER_FILTER_KEYS.get(field) === 'pmid') value = pmidValue(value);
  if (mixesOrWithPlus(field, value)) throw mixedAndOrError(key);
  const converted = convertedValue(key, field, value, bareRors);
  if (mixesOrWithSpace(field, converted)) throw mixedAndOrError(key);
  const phrase = quotedPhrase(key, field, converted);
  if (phrase !== undefined) return phrase;
  /**
   * A value the caller wrapped in quotes goes out as written, its `+` a literal character, and
   * carries no `"` beyond that pair. Free-text search values are the exception: OpenAlex reads a
   * `"` there as its own exact-phrase syntax, so a search value keeps its quotes and is left as-is.
   */
  if (!isFreeTextSearchKey(field) && isQuoted(converted.trim())) {
    assertNoInteriorQuote(key, converted);
    return converted;
  }
  assertPairedQuotes(key, converted);
  if (keepsPlusLiteral(field)) return converted;
  return converted.replaceAll('+', ' ');
}
