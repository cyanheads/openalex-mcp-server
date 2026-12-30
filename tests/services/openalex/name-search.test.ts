/**
 * @fileoverview Tests for the name-search rules: which names OpenAlex searches among few types,
 * and which source rows a short name brings.
 * @module services/openalex/name-search.test
 */

import { describe, expect, it } from 'vitest';
import {
  type AutocompleteRow,
  bestSourceMatches,
  crossTypeMatches,
  isShortName,
  matchedByAlias,
} from '@/services/openalex/name-search.js';

describe('isShortName (gh #191)', () => {
  // OpenAlex branches on `len(q) <= 5` of the query as sent: code points, spaces included.
  it.each([
    ['a', true],
    ['PNAS', true],
    ['graph', true],
    ['graphe', false],
    ['Lancet', false],
    ['Cell ', true],
    ['Cell  ', false],
    ['  Cell', false],
    ['人工知能研', true],
    ['人工知能研究', false],
    // Five code points in six UTF-16 units, then six in seven.
    ['😀gene', true],
    ['😀genes', false],
    // A combining mark is a code point of its own: composed, this name has five.
    ['O\u0308kolo', false],
    ['\u00d6kolo', true],
  ])('reads %j as short: %s', (query, short) => {
    expect(isShortName(query)).toBe(short);
  });
});

/**
 * OpenAlex finds a filter value by its other names and its description too, and ranks it by the
 * works under it: `NIH` matches Nihon, `Li` the word "license". Rows as it answered each name on
 * 2026-12-29, trimmed.
 */
describe('filter values found by another name (gh #192)', () => {
  const row = (
    entity_type: string | null,
    id: string,
    display_name: string,
    external_id: string | null = null,
  ): AutocompleteRow => ({
    id: `https://openalex.org/${id}`,
    display_name,
    works_count: 1,
    cited_by_count: 0,
    entity_type,
    external_id,
    filter_key: entity_type === null ? 'language' : `${entity_type}.key`,
    hint: null,
  });
  const country = (code: string, name: string) => row('country', `countries/${code}`, name, code);
  const license = (slug: string, name: string) => row('license', `licenses/${slug}`, name);
  const institution = (id: string, name: string) => row('institution', id, name);
  const ids = (query: string, rows: AutocompleteRow[]) =>
    crossTypeMatches(rows, query).map((r) => r.id.replace('https://openalex.org/', ''));

  it.each([
    ['NIH', country('JP', 'Japan')],
    ['JAMA', country('JM', 'Jamaica')],
    ['King', country('GB', 'United Kingdom')],
    ['Li', license('cc-by', 'CC BY')],
    ['Dutch', country('NL', 'Netherlands')],
    ['retracted', row('type', 'types/retraction', 'retraction')],
  ])('%s: lists it after the entities', (query, value) => {
    const rows = [value, institution('I1', 'First'), institution('I2', 'Second')];
    expect(ids(query, rows)).toEqual(['I1', 'I2', value.id.replace('https://openalex.org/', '')]);
  });

  it.each([
    ['germany', country('DE', 'Germany')],
    ['Korea', country('KR', 'South Korea')],
    ['UK', country('GB', 'United Kingdom')],
    ['usa', country('US', 'United States')],
    ['us', country('US', 'United States')],
    ['Türkiye', country('TR', 'Türkiye')],
    ['turkiye', country('TR', 'Türkiye')],
    ['cc-by', license('cc-by-nc', 'CC BY-NC')],
    ['CC0', license('public-domain', 'public domain (CC0)')],
    ['book chapter', row('type', 'types/book-chapter', 'book-chapter')],
    ['climate action', row('sdg', 'sdgs/13', 'Climate action')],
    ['english', row(null, 'languages/en', 'English')],
  ])('%s: leaves the one it names where OpenAlex ranked it', (query, value) => {
    const [first] = crossTypeMatches([value, institution('I1', 'First')], query);
    expect(first?.id).toBe(value.id);
    expect(first && matchedByAlias(first, query)).toBe(false);
  });

  it('keeps the order within each part, and every row', () => {
    const rows = [
      license('cc-by', 'CC BY'),
      institution('I1', 'Université libre de Bruxelles'),
      country('LI', 'Liechtenstein'),
      license('other-oa', 'other open access'),
      institution('I2', 'Lille'),
    ];
    expect(ids('Li', rows)).toEqual([
      'I1',
      'countries/LI',
      'I2',
      'licenses/cc-by',
      'licenses/other-oa',
    ]);
  });

  it('never reads an entity as one, whatever its name', () => {
    const [match] = crossTypeMatches([institution('I1', 'National Institutes of Health')], 'NIH');
    expect(match && matchedByAlias(match, 'NIH')).toBe(false);
  });

  it('reads punctuation alone as naming nothing', () => {
    const [match] = crossTypeMatches([country('ES', 'Spain')], '&');
    expect(match && matchedByAlias(match, '&')).toBe(true);
  });
});

describe('bestSourceMatches (gh #191)', () => {
  const source = (id: string, display_name: string, works_count: number): AutocompleteRow => ({
    id: `https://openalex.org/${id}`,
    display_name,
    works_count,
    cited_by_count: 0,
    entity_type: 'source',
    external_id: null,
    filter_key: 'primary_location.source.id',
    hint: null,
  });
  const ids = (rows: AutocompleteRow[]) =>
    bestSourceMatches(rows).map((r) => r.id.replace('https://openalex.org/', ''));

  // Rows as OpenAlex answered each name on 2026-12-29, trimmed to the first few.
  it.each([
    [
      'the first match alone',
      [
        source('S125754415', 'Proceedings of the National Academy of Sciences', 173517),
        source('S4220651275', 'PNAS Nexus', 2236),
      ],
      ['S125754415'],
    ],
    [
      'both records of one name',
      [
        source('S4393911389', 'BMJ', 389074),
        source('S4393917726', 'BMJ', 67151),
        source('S79054089', 'BMJ Open', 47457),
      ],
      ['S4393911389', 'S4393917726'],
    ],
    [
      'a second record of the name past another source, in another case',
      [
        source('S42921845', 'SLEEP', 20245),
        source('S1', 'Sleep Medicine', 9000),
        source('S4210231501', 'Sleep', 118),
      ],
      ['S42921845', 'S4210231501'],
    ],
    [
      'the first match with works, past an empty record',
      [
        source('S4393918197', 'KDD', 0),
        source('S4363608767', 'ACM SIGKDD Conference on Knowledge Discovery and Data Mining', 8508),
        source('S2725003523', 'Kokusai tsūshin no kenkyū', 518),
      ],
      ['S4363608767'],
    ],
    [
      'no empty record of the same name',
      [source('S1', 'Spine', 23820), source('S2', 'Spine', 0)],
      ['S1'],
    ],
    ['nothing when every match is empty', [source('S1', 'KDD', 0)], []],
    ['nothing when none matched', [], []],
  ])('takes %s', (_label, rows, expected) => {
    expect(ids(rows)).toEqual(expected);
  });

  it('shapes a source as a typed search does, without its filter key', () => {
    const [match] = bestSourceMatches([source('S1', 'Science &amp; Society', 12)]);
    expect(match).toMatchObject({ display_name: 'Science & Society', entity_type: 'source' });
    expect(match).not.toHaveProperty('filter_key');
  });
});
