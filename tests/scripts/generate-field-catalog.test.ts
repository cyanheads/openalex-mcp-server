/**
 * @fileoverview Tests for the field-catalog generator's parsing, fetching, and drift report, run
 * against a stubbed `fetch`. Importing the script runs nothing: its entry point is gated on
 * `import.meta.main`.
 * @module tests/scripts/generate-field-catalog
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Catalog,
  diffCatalog,
  fetchCatalog,
  parseValidFields,
} from '../../scripts/generate-field-catalog.js';

const ENTITY_TYPES = [
  'works',
  'authors',
  'sources',
  'institutions',
  'topics',
  'keywords',
  'publishers',
  'funders',
  'awards',
] as const;

/** OpenAlex's 400 for a bogus field, with its valid-field list in the wording of each context. */
function invalidFieldBody(context: string, fields: readonly string[]): string {
  const message =
    context === 'filter'
      ? `_generate_catalog_bogus_field is not a valid field. Valid fields are underscore or hyphenated versions of: ${fields.join(', ')}.`
      : `_generate_catalog_bogus_field is not a valid select field. Valid fields: ${fields.join(', ')}.`;
  return JSON.stringify({ error: 'Invalid query parameters error.', message });
}

/** Lists each entity type's stubbed 400 reports, before the generator drops refused filters. */
const UPSTREAM_LISTS: Record<string, { filter: string[]; select: string[] }> = {
  works: {
    filter: [
      'apc_list.provenance',
      'apc_paid.provenance',
      'concepts_count',
      'datasets',
      'fulltext_origin',
      'has_embeddings',
      'institution_assertions.country_code',
      'institution_assertions.id',
      'institution_assertions.lineage',
      'institution_assertions.ror',
      'institution_assertions.type',
      'is_pulled',
      'type_crossref',
      'volume.id',
      'semantic.search',
      'topics_count',
    ],
    select: ['id', 'datasets', 'parent_works', 'volume'],
  },
  authors: { filter: ['is_claimed', 'scopus'], select: ['id'] },
  sources: { filter: ['is_in_jstage', 'is_in_jstage_since_year', 'issn'], select: ['id'] },
  institutions: { filter: ['concept.id', 'concepts.id', 'x_concepts.id', 'ror'], select: ['id'] },
};

/** Answer each `/<entity>?filter|select=` request from `respond`, recording what was asked. */
function stubOpenAlex(respond: (entityType: string, context: string) => Response): string[] {
  const asked: string[] = [];
  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const url = new URL(String(input));
    const entityType = url.pathname.slice(1);
    const context = url.searchParams.has('filter') ? 'filter' : 'select';
    asked.push(`${entityType}/${context}`);
    return Promise.resolve(respond(entityType, context));
  });
  return asked;
}

function listResponse(entityType: string, context: string): Response {
  const lists = UPSTREAM_LISTS[entityType] ?? { filter: ['id'], select: ['id'] };
  return new Response(invalidFieldBody(context, lists[context as 'filter' | 'select']), {
    status: 400,
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseValidFields', () => {
  it.each([
    ['filter', ['abstract.search', 'authorships.author.id', 'x_concepts.id']],
    ['select', ['id', 'doi', 'parent_works']],
  ])('reads the %s list from its 400 wording', (context, fields) => {
    expect(parseValidFields(invalidFieldBody(context, fields), `works/${context}`)).toEqual(fields);
  });

  it.each([
    ['a body that is not JSON', '<html>Bad Request</html>'],
    ['a JSON body with no message', JSON.stringify({ error: 'Invalid query parameters error.' })],
    ['a message with no valid-field list', JSON.stringify({ message: 'zz is not a valid field.' })],
    ['a valid-field label with nothing after it', JSON.stringify({ message: 'Valid fields: .' })],
  ])('throws on %s rather than reading an empty list', (_label, body) => {
    expect(() => parseValidFields(body, 'works/filter')).toThrow(
      /^works\/filter: the HTTP 400 body carries no valid-field list/,
    );
  });
});

describe('fetchCatalog', () => {
  it('reads every entity type and context, dropping the filter keys OpenAlex refuses', async () => {
    const asked = stubOpenAlex(listResponse);

    const catalog = await fetchCatalog();

    expect(asked).toHaveLength(ENTITY_TYPES.length * 2);
    expect(Object.keys(catalog)).toEqual([...ENTITY_TYPES]);
    expect(catalog.works).toEqual({
      filter: ['is_pulled'],
      // select lists are never pruned: `volume` leaves only when upstream stops listing it
      select: ['id', 'datasets', 'parent_works', 'volume'],
    });
    expect(catalog.authors.filter).toEqual(['is_claimed']);
    expect(catalog.sources.filter).toEqual(['issn']);
    expect(catalog.institutions.filter).toEqual(['ror']);
    expect(catalog.awards).toEqual({ filter: ['id'], select: ['id'] });
  });

  it.each([
    [429, 'a burst throttle'],
    [503, 'an outage'],
    [200, 'a success'],
  ])('fails the run on an HTTP %i (%s) instead of emptying the list', async (status) => {
    stubOpenAlex((entityType, context) =>
      entityType === 'sources' && context === 'select'
        ? new Response('{}', { status })
        : listResponse(entityType, context),
    );

    await expect(fetchCatalog()).rejects.toThrow(
      `sources/select: expected an HTTP 400 carrying the valid-field list, got HTTP ${status}.`,
    );
  });

  it('fails the run on a 400 whose body carries no valid-field list', async () => {
    stubOpenAlex((entityType, context) =>
      entityType === 'awards' && context === 'filter'
        ? new Response('<html>400</html>', { status: 400 })
        : listResponse(entityType, context),
    );

    await expect(fetchCatalog()).rejects.toThrow(
      /^awards\/filter: the HTTP 400 body carries no valid-field list/,
    );
  });
});

describe('diffCatalog', () => {
  /** A catalog whose every list is `['id']`, with `overrides` laid over it. */
  function catalog(overrides: Partial<Catalog> = {}): Catalog {
    const base = Object.fromEntries(
      ENTITY_TYPES.map((entityType) => [entityType, { filter: ['id'], select: ['id'] }]),
    ) as Catalog;
    return { ...base, ...overrides };
  }

  it('reports nothing when the lists hold the same names, in any order', () => {
    expect(
      diffCatalog(
        catalog({ works: { filter: ['a', 'b'], select: ['id'] } }),
        catalog({ works: { filter: ['b', 'a'], select: ['id'] } }),
      ),
    ).toEqual([]);
  });

  it('names each missing and extra field under its entity type and context', () => {
    const committed = catalog({
      works: { filter: ['id', 'volume.id'], select: ['id', 'volume'] },
      institutions: { filter: ['id', 'concepts.id'], select: ['id'] },
    });
    const upstream = catalog({
      works: { filter: ['id', 'is_pulled', 'lineage'], select: ['id', 'parent_works'] },
      institutions: { filter: ['id'], select: ['id'] },
    });

    expect(diffCatalog(committed, upstream)).toEqual([
      'works/filter: 2 missing, 1 extra',
      '  missing  is_pulled',
      '  missing  lineage',
      '  extra    volume.id',
      'works/select: 1 missing, 1 extra',
      '  missing  parent_works',
      '  extra    volume',
      'institutions/filter: 0 missing, 1 extra',
      '  extra    concepts.id',
    ]);
  });
});
