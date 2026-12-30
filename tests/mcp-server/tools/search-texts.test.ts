/**
 * @fileoverview Tests for what OpenAlex makes of a wildcard in a searched text: the notice for one
 * it dropped from a search it answered, and which texts it expands one in.
 * @module mcp-server/tools/search-texts.test
 */

import { describe, expect, it } from 'vitest';
import {
  droppedWildcardNotice,
  expandsWildcard,
  type SearchTextsRequest,
  searchedTexts,
} from '@/mcp-server/tools/search-texts.js';
import { renderedText } from '../../helpers/markdown.js';

const works = (request: Partial<SearchTextsRequest>): string | undefined =>
  droppedWildcardNotice({ entityType: 'works', ...request });

const QUERY_REMEDY = 'To expand it, set search_mode to "exact", which also turns off stemming.';

describe('droppedWildcardNotice', () => {
  it('names the word, the input, and the mode that expands it', () => {
    expect(works({ query: 'machin* learning health care' })).toBe(
      `OpenAlex read the wildcard in \`machin*\` as punctuation, so \`query\` matched the letters around it as whole words and no other endings or spellings. ${QUERY_REMEDY}`,
    );
  });

  // The seven stemmed filters, each of which answered with and without the `*` alike (2026-12-29).
  it.each([
    'abstract.search',
    'default.search',
    'display_name.search',
    'fulltext.search',
    'title.search',
    'title_abstract_keywords.search',
    'title_and_abstract.search',
  ])('points %s to its exact form', (key) => {
    const notice = works({ filters: { [key]: 'machin* learning health care' } });
    expect(notice).toContain(`\`${key}\` matched the letters around it`);
    expect(notice).toContain(`To expand it, use the \`${key}.exact\` filter`);
  });

  it.each([
    ['inside a word', 'wom?n health in rural india', 'wom?n'],
    ['a `*` inside a word', 'colo*r vision in primates today', 'colo*r'],
    ['after a hyphen', 'the e-cigarette* use of teenagers', 'e-cigarette*'],
    ['beyond ASCII', 'los niño?as de la calle', 'niño?as'],
    ['in a script with combining marks', 'मशीन* लर्निंग स्वास्थ्य सेवा', 'मशीन*'],
    [
      'in one alternative of a list',
      'deep learning in medicine|machin* learning in health care',
      'machin*',
    ],
    ['inside parentheses', '(machin* learning health care)', 'machin*'],
    ['beside a quoted phrase', '"health care" and machin* learning', 'machin*'],
  ])('reads a wildcard %s', (_label, query, word) => {
    expect(works({ query })).toContain(`OpenAlex read the wildcard in \`${word}\` as punctuation`);
  });

  it.each([
    ['a question', 'Should we ditch impact factors?'],
    ['a question mark before a closing quote', 'he asked "is it safe?" and left'],
    ['a footnote mark', '*On Bullshit* and other short essays'],
    ['a `*` after one or two characters', 'the A* search algorithm and C*-algebras'],
    ['no wildcard', 'machine learning in health care'],
    [
      'a wildcard in a quoted phrase, which OpenAlex expands',
      '"machin* learning" for rural health care',
    ],
  ])('says nothing about %s', (_label, query) => {
    expect(works({ query })).toBeUndefined();
  });

  it.each<[string, Partial<SearchTextsRequest>]>([
    ['an exact query', { query: 'machin* learning health care', searchMode: 'exact' }],
    ['a semantic query', { query: 'machin* learning health care', searchMode: 'semantic' }],
    ['an exact filter', { filters: { 'title.search.exact': 'machin* learning health care' } }],
    // These three expand a wildcard as written: `joh* smith andrew james` found 1,862 works,
    // `joh smith andrew james` 2 (2026-12-29).
    ['author names', { filters: { 'raw_author_name.search': 'joh* smith andrew james' } }],
    ['affiliations', { filters: { 'raw_affiliation_strings.search': 'univ* of north texas' } }],
    ['keywords', { filters: { 'keyword.search': 'machin* learning' } }],
    ['a filter that searches nothing', { filters: { doi: '10.1000/abcd?x=abcd*' } }],
    [
      'another entity type',
      { entityType: 'sources', query: 'journ* of clinical medicine research' },
    ],
  ])('says nothing about %s', (_label, request) => {
    expect(works(request)).toBeUndefined();
  });

  /**
   * A filter value holding a comma goes out as one quoted phrase, where the wildcard expands:
   * `title.search:"machin* learning, health care"` found a work, and the same without `*` none
   * (live, 2026-12-29). `query` is sent as typed, comma or not.
   */
  it('reads a filter value with a comma as the quoted phrase it is sent as', () => {
    const text = 'machin* learning, health care';
    expect(works({ filters: { 'title.search': text } })).toBeUndefined();
    expect(works({ query: text })).toContain('OpenAlex read the wildcard in `machin*`');
  });

  it('gives each text its own sentence, and counts the words past the third', () => {
    const notice = works({
      query: 'alph* beta* gamm* delt* alph* epsi*',
      filters: { 'title.search': 'machin* learning health care', type: 'article' },
    });
    expect(notice).toContain('the wildcard in `alph*`, `beta*`, `gamm*` and 2 more as punctuation');
    expect(notice).toContain('the wildcard in `machin*` as punctuation, so `title.search` matched');
  });

  it('keeps caller text literal in Markdown', () => {
    const notice = works({ query: 'the _new_`machin* learning health care' }) ?? '';
    expect(renderedText(notice)).toContain('in _new_`machin* as punctuation');
  });
});

describe('expandsWildcard', () => {
  const expands = (request: Partial<SearchTextsRequest>): boolean =>
    searchedTexts({ entityType: 'works', ...request }).some(expandsWildcard);

  it.each<[string, Partial<SearchTextsRequest>, boolean]>([
    [
      'a stemmed filter value with a comma, which is sent as a quoted phrase',
      { filters: { 'title.search': 'machin* learning, health care' } },
      true,
    ],
    ['an exact query', { query: 'machin* learning', searchMode: 'exact' }, true],
    ['a one-word exact query ending in "?"', { query: 'psoriati?', searchMode: 'exact' }, true],
    ['an exact question', { query: 'is it safe?', searchMode: 'exact' }, false],
    ['a stemmed query', { query: 'machin* learning in health care' }, false],
    ['a quoted phrase in a stemmed query', { query: '"machin* learning" in health' }, true],
    ['a stemmed question', { query: 'Should we ditch impact factors?' }, false],
    ['a source name', { entityType: 'sources', query: 'journ* medicine' }, true],
  ])('reads %s as OpenAlex does', (_label, request, expected) => {
    expect(expands(request)).toBe(expected);
  });
});
