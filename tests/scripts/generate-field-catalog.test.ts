/**
 * @fileoverview Tests for the field-catalog generator's parsing, fetching, drift report, and filter
 * key check, run against a stubbed `fetch`. Importing the script runs nothing: its entry point is
 * gated on `import.meta.main`.
 * @module tests/scripts/generate-field-catalog
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Catalog,
  checkFilterKeys,
  diffCatalog,
  fetchCatalog,
  parseValidFields,
  readKeyAnswer,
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

/** OpenAlex's JSON error body for `message`. */
function errorBody(message: string): string {
  return JSON.stringify({ error: 'Invalid query parameters error.', message });
}

const PLAN_GATED =
  'The "from_created_date:1" filter is part of daily sync, which comes with the Member+ and Partner plans. See https://help.openalex.org/access/sync/ for details.';

describe('readKeyAnswer (gh #177)', () => {
  /** The wordings OpenAlex answers with, as read off every listed filter key. */
  it.each([
    [200, '{"meta":{"count":0},"results":[]}', 'usable'],
    [400, errorBody("scopus can't be used as a filter: authors carry no Scopus IDs."), 'refused'],
    [
      400,
      errorBody(
        'semantic.search is not a filter. For semantic search use the search.semantic parameter.',
      ),
      'refused',
    ],
    [400, errorBody('Value for is_pulled must be true or false, not 1.'), 'usable'],
    [400, errorBody('Value for param publication_date is an invalid date.'), 'usable'],
    [
      400,
      errorBody("'1' is not a country code: country_code takes two-letter ISO 3166-1 codes."),
      'usable',
    ],
    [400, errorBody("'1' is not a valid OpenAlex ID."), 'usable'],
    [400, errorBody('1 is not an arXiv id for arxiv; use e.g. 2305.18290'), 'usable'],
    [400, errorBody('Enter more than 3 characters to search this field.'), 'usable'],
    [403, errorBody(PLAN_GATED), 'unchecked'],
    [403, errorBody('Forbidden.'), 'unrecognized'],
    [400, errorBody('scopus is not a valid field.'), 'unrecognized'],
    [400, '<html>Bad Request</html>', 'unrecognized'],
    [500, '<html>Internal Server Error</html>', 'unrecognized'],
  ])('reads HTTP %i %s as %s', (status, body, expected) => {
    expect(readKeyAnswer(status, body, 'works/filter key')).toBe(expected);
  });

  it('throws on an HTTP 429, naming the key, rather than reporting every later key', () => {
    expect(() => readKeyAnswer(429, errorBody('Rate limit exceeded'), 'works/filter doi')).toThrow(
      /^works\/filter doi: HTTP 429, .*Rate limit exceeded/,
    );
  });
});

describe('checkFilterKeys (gh #177)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const REFUSED = new Response(errorBody("key can't be used as a filter: it is empty."), {
    status: 400,
  });

  /**
   * Answer each list request from `listResponse()` and each key request from `answers`, by
   * `<entity type>/<key>` — a call's answer, an array one per attempt — or with a match.
   */
  function stubKeys(answers: Record<string, Response | Response[]>) {
    const asked: string[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      const entityType = url.pathname.slice(1);
      const filter = url.searchParams.get('filter') ?? '';
      mostInFlight = Math.max(mostInFlight, ++inFlight);
      await Promise.resolve();
      inFlight--;
      if (filter.startsWith('_generate_catalog_bogus_field')) {
        return listResponse(entityType, 'filter');
      }
      asked.push(`${entityType}?${url.search.slice(1)}`);
      const answer = answers[`${entityType}/${filter.slice(0, filter.lastIndexOf(':'))}`];
      const response = Array.isArray(answer) ? (answer.shift() ?? answer[0]) : answer;
      return response?.clone() ?? new Response('{"results":[]}');
    });
    return { asked, mostInFlight: () => mostInFlight };
  }

  /** Every key `UPSTREAM_LISTS` lists that the script records as unusable, refused as it says. */
  const STILL_REFUSED: Record<string, Response> = Object.fromEntries(
    Object.entries(UPSTREAM_LISTS).flatMap(([entityType, { filter }]) =>
      filter
        .filter((key) => !['is_pulled', 'is_claimed', 'issn', 'ror'].includes(key))
        .map((key) => [`${entityType}/${key}`, REFUSED]),
    ),
  );
  const KEY_COUNT =
    Object.values(UPSTREAM_LISTS).reduce((sum, { filter }) => sum + filter.length, 0) + 5;

  async function check() {
    const report = checkFilterKeys();
    report.catch(() => {});
    await vi.runAllTimersAsync();
    return report;
  }

  it('reports nothing when OpenAlex refuses the recorded keys alone', async () => {
    const { asked, mostInFlight } = stubKeys(STILL_REFUSED);

    expect(await check()).toEqual({
      checked: KEY_COUNT,
      refused: [],
      restored: [],
      unchecked: [],
      unrecognized: [],
    });
    expect(asked).toHaveLength(KEY_COUNT);
    expect(asked[0]).toBe('works?filter=apc_list.provenance:1&per_page=1&select=id');
    expect(mostInFlight()).toBe(1);
  });

  it('reports a catalogued key refused and a recorded key usable again', async () => {
    const { 'authors/scopus': _restored, ...rest } = STILL_REFUSED;
    stubKeys({ ...rest, 'works/is_pulled': REFUSED });

    expect(await check()).toMatchObject({
      refused: ['works/is_pulled'],
      restored: ['authors/scopus'],
      unrecognized: [],
    });
  });

  it('keeps a plan-gated key and an answer it cannot read apart from both', async () => {
    stubKeys({
      ...STILL_REFUSED,
      'authors/is_claimed': new Response(errorBody(PLAN_GATED), { status: 403 }),
      'sources/issn': new Response(errorBody('issn is under maintenance.'), { status: 400 }),
    });

    expect(await check()).toMatchObject({
      refused: [],
      restored: [],
      unchecked: ['authors/is_claimed'],
      unrecognized: ['sources/issn: HTTP 400 issn is under maintenance.'],
    });
  });

  it('asks again after a throttle and a server error, and reads the answer that follows', async () => {
    const { asked } = stubKeys({
      ...STILL_REFUSED,
      'institutions/ror': [
        new Response(errorBody('Rate limit exceeded'), { status: 429 }),
        new Response('Bad Gateway', { status: 502 }),
        REFUSED,
      ],
    });

    expect(await check()).toMatchObject({ checked: KEY_COUNT, refused: ['institutions/ror'] });
    expect(asked.filter((request) => request.includes('=ror:1'))).toHaveLength(3);
  });

  it('gives up on a server error after three attempts and goes on to the next key', async () => {
    const { asked } = stubKeys({
      ...STILL_REFUSED,
      'sources/issn': new Response('Internal Server Error', { status: 500 }),
    });

    expect(await check()).toMatchObject({
      checked: KEY_COUNT,
      unrecognized: ['sources/issn: HTTP 500 Internal Server Error'],
    });
    expect(asked.filter((request) => request.includes('=issn:1'))).toHaveLength(3);
  });

  it('stops the run on a key still throttled after three attempts', async () => {
    const { asked } = stubKeys({
      ...STILL_REFUSED,
      'sources/issn': new Response(errorBody('Rate limit exceeded'), { status: 429 }),
    });

    await expect(check()).rejects.toThrow(/^sources\/filter issn: HTTP 429/);
    expect(asked.at(-1)).toContain('=issn:1');
    expect(asked.some((request) => request.startsWith('institutions'))).toBe(false);
  });
});
