/**
 * @fileoverview The rows of an OpenAlex name search: which of autocomplete's rows are matches, how
 * each is shaped, and which names OpenAlex searches among only some types.
 * @module services/openalex/name-search
 */

import { countryCodeOf } from './filter-values.js';
import { normalizeProviderValue } from './provider-text.js';
import { AUTOCOMPLETE_ENTITY_TYPES, type AutocompleteRecord } from './types.js';

/** An autocomplete row as OpenAlex sends it. */
export interface AutocompleteRow
  extends Omit<AutocompleteRecord, 'entity_type' | 'filter_key' | 'is_pulled'> {
  /** Null on a language: OpenAlex's map of search index to type has no entry for that one. */
  entity_type: string | null;
  filter_key?: string;
}

const SEARCHABLE_TYPES: ReadonlySet<string> = new Set(
  AUTOCOMPLETE_ENTITY_TYPES.map((type) => type.replace(/s$/, '')),
);

/**
 * The types only a cross-type search returns. Each row is a value of one works filter, named by
 * its `filter_key`, rather than an entity a tool here opens by ID.
 */
const FILTER_VALUE_TYPES: ReadonlySet<string> = new Set([
  'country',
  'language',
  'license',
  'sdg',
  'type',
]);

/** The longest name, in code points, that a cross-type search takes to only some of the types. */
const SHORT_NAME_MAX_CODE_POINTS = 5;

/**
 * Does a search for `query` with no entity type cover only authors, institutions, countries, and
 * licenses? OpenAlex counts the code points of `q` as sent, surrounding spaces included
 * (`len(q) <= 5` in ourresearch/openalex-elastic-api `autocomplete/full.py`), so this reads the
 * same untrimmed string the request carries.
 */
export function isShortName(query: string): boolean {
  return [...query].length <= SHORT_NAME_MAX_CODE_POINTS;
}

/** Shape the rows of a typed search, each a match of the type searched. */
export function typedMatches(rows: AutocompleteRow[]): AutocompleteRecord[] {
  return rows.map(({ filter_key: _, ...match }) =>
    normalizeProviderValue(match as AutocompleteRecord),
  );
}

/**
 * Is a match a filter value that OpenAlex found for `query` by another of its names or by its
 * description, rather than by its name or its country code? `NIH` finds Japan (Nihon), and `Li`
 * every license. An entity is never one: OpenAlex finds those by the names they go by.
 */
export function matchedByAlias(match: AutocompleteRecord, query: string): boolean {
  if (!FILTER_VALUE_TYPES.has(match.entity_type)) return false;
  if (match.entity_type === 'country' && countryCodeOf(query.trim()) === match.external_id) {
    return false;
  }
  const typed = nameWords(query);
  const name = nameWords(match.display_name ?? '');
  return (
    typed.length === 0 || !name.some((_, at) => typed.every((word, n) => name[at + n] === word))
  );
}

/** A name as whole words to compare, without case, accents, or punctuation. */
function nameWords(name: string): string[] {
  return (
    name
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/**
 * Shape the rows of a cross-type search for `query`, in OpenAlex's order, but for the filter values
 * it did not find by name: those follow the rest. OpenAlex ranks by works, and a country or license
 * has more than any entity, so one found by a stray word would lead the list. A filter-value row
 * keeps its `filter_key`; on the searchable types it would only repeat what the type says. Rows of
 * any other type are left out, a `filter` row above all: it is a suggestion, whose `id` is the
 * boolean, year, or status to filter by.
 */
export function crossTypeMatches(rows: AutocompleteRow[], query: string): AutocompleteRecord[] {
  const matches = rows.flatMap((row) => {
    const { filter_key, ...match } = row;
    const entity_type = match.entity_type ?? (filter_key === 'language' ? 'language' : '');
    if (SEARCHABLE_TYPES.has(entity_type)) {
      return normalizeProviderValue({ ...match, entity_type });
    }
    if (!FILTER_VALUE_TYPES.has(entity_type)) return [];
    return normalizeProviderValue({ ...match, entity_type, ...(filter_key && { filter_key }) });
  });
  return [
    ...matches.filter((match) => !matchedByAlias(match, query)),
    ...matches.filter((match) => matchedByAlias(match, query)),
  ];
}

/**
 * The source matches a short name is worth: OpenAlex's first with any works, then any other of that
 * name, since one journal can hold a record per ISSN. An empty record can rank first (`KDD`, ahead
 * of the conference), and the rows after the first are mostly other journals. Names are compared
 * without case: `SLEEP` and `Sleep` are two records of one name.
 */
export function bestSourceMatches(rows: AutocompleteRow[]): AutocompleteRecord[] {
  const [best, ...others] = typedMatches(rows.filter((row) => (row.works_count ?? 0) > 0));
  if (best === undefined) return [];
  const name = comparableName(best);
  return [best, ...others.filter((other) => comparableName(other) === name)];
}

function comparableName(match: AutocompleteRecord): string | undefined {
  return match.display_name?.trim().toLowerCase();
}
