/**
 * @fileoverview The texts a call searches, in `query` or a `.search` filter, and what OpenAlex makes
 * of the wildcards in each: which it expands, and which it drops from a search it still answers.
 * @module mcp-server/tools/search-texts
 */

import { codeSpan } from '@/mcp-server/tools/escape-markdown.js';
import { isFreeTextSearchKey, quotedCommaValue } from '@/services/openalex/filter-values.js';
import type { EntityType, SearchParams } from '@/services/openalex/types.js';

/**
 * The works filters that search full text, as `query` does; `default.search` is OpenAlex's older
 * name for `fulltext.search`. No other entity type has full text or a title-and-abstract search.
 */
const FULL_TEXT_FILTERS: ReadonlySet<string> = new Set([
  'default.search',
  'default.search.exact',
  'fulltext.search',
  'fulltext.search.exact',
]);

/**
 * The works filters that search stemmed text, as a keyword `query` does. The other `.search`
 * filters on works (`keyword`, `raw_affiliation_strings`, `raw_author_name`) and those of every
 * other entity type expand a wildcard as written.
 */
const STEMMED_FILTERS: ReadonlySet<string> = new Set([
  'abstract.search',
  'default.search',
  'display_name.search',
  'fulltext.search',
  'title.search',
  'title_abstract_keywords.search',
  'title_and_abstract.search',
]);

/**
 * A `*` after three characters of a word, or a `?` inside one. Any other is punctuation to OpenAlex
 * in a search of several words: a title's question mark, a footnote mark, `A*`, `C*-algebras`.
 */
const WILDCARD = /[\p{L}\p{M}\p{N}]{3}\*|[\p{L}\p{M}\p{N}]\?[\p{L}\p{N}]/u;

/** The `?` that ends a search of one word is a wildcard too (`psoriati?`). */
const ONE_WORD_WILDCARD = /^[\p{L}\p{M}\p{N}]+\?$/u;

const QUOTED_PHRASE = /"[^"]*"/g;

/** Markdown emphasis pasted with a title (`*On Bullshit*`), whose closing `*` is no wildcard. */
const EMPHASIS = /(?<![\p{L}\p{N}])\*[^*]*\*/gu;

/** Most words a notice names from one text; the rest are counted. */
const NAMED_WORDS = 3;

/** One text a call searches. */
export interface SearchedText {
  /** Searched as written, without stemming. */
  exact: boolean;
  fullText: boolean;
  /** `query`, or the filter key. */
  name: string;
  /** Matched against stemmed text, where only a quoted phrase keeps its wildcards. */
  stemmed: boolean;
  /** As it is sent: a filter value holding a comma goes out as one quoted phrase. */
  text: string;
}

/** What the caller sent, as far as the texts it searches depend on it. */
export interface SearchTextsRequest {
  entityType: EntityType;
  filters?: Readonly<Record<string, string>> | undefined;
  query?: string | undefined;
  searchMode?: SearchParams['searchMode'];
}

/** The texts a request searches word by word. Semantic search embeds `query` instead. */
export function searchedTexts({
  entityType,
  filters,
  query,
  searchMode,
}: SearchTextsRequest): SearchedText[] {
  const works = entityType === 'works';
  const texts = Object.entries(filters ?? {})
    .filter(([key]) => isFreeTextSearchKey(key))
    .map(([name, value]) => ({
      name,
      text: (value.includes(',') ? quotedCommaValue(name, value) : undefined) ?? value,
      exact: name.endsWith('.exact'),
      fullText: works && FULL_TEXT_FILTERS.has(name),
      stemmed: works && STEMMED_FILTERS.has(name),
    }));
  if (!query || searchMode === 'semantic') return texts;
  const exact = searchMode === 'exact';
  return [
    { name: 'query', text: query, exact, fullText: works, stemmed: works && !exact },
    ...texts,
  ];
}

/** Does OpenAlex expand a wildcard in this text? */
export function expandsWildcard({ stemmed, text }: SearchedText): boolean {
  if (!stemmed) return WILDCARD.test(text) || ONE_WORD_WILDCARD.test(text.trim());
  return (text.match(QUOTED_PHRASE) ?? []).some((phrase) => WILDCARD.test(phrase));
}

/** The words of an answered stemmed search whose wildcard OpenAlex dropped. */
function droppedWildcards({ stemmed, text }: SearchedText): string[] {
  if (!stemmed) return [];
  const words = text
    .replace(QUOTED_PHRASE, ' ')
    .replace(EMPHASIS, ' ')
    .split(/[\s|()]+/)
    .filter((word) => WILDCARD.test(word));
  return [...new Set(words)];
}

/**
 * The notice for a search OpenAlex answered after dropping a wildcard from it. A stemmed search of
 * works refuses an unquoted wildcard when it is short or Boolean, which fails the call, and reads
 * one as punctuation in a search of four or more plain words, where nothing in the answer says so:
 * `machin* learning health care` found the 8 works of `machin learning health care` (live,
 * 2026-12-29). So any unquoted wildcard in a search that was answered was dropped.
 */
export function droppedWildcardNotice(request: SearchTextsRequest): string | undefined {
  const notices = searchedTexts(request).flatMap((searched) => {
    const words = droppedWildcards(searched);
    if (words.length === 0) return [];
    const { name } = searched;
    const more = words.length - NAMED_WORDS;
    const named = words.slice(0, NAMED_WORDS).map(codeSpan).join(', ');
    const remedy =
      name === 'query' ? 'set search_mode to "exact"' : `use the \`${name}.exact\` filter`;
    return `OpenAlex read the wildcard in ${named}${more > 0 ? ` and ${more} more` : ''} as punctuation, so \`${name}\` matched the letters around it as whole words and no other endings or spellings. To expand it, ${remedy}, which also turns off stemming.`;
  });
  return notices.length === 0 ? undefined : notices.join(' ');
}
