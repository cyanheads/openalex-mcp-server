/**
 * @fileoverview Tests for groups with statistics: which calls take the query-object route, what each
 * sends through the real client, and how the answer becomes the groups a plain group_by returns.
 * Answers are live captures of 2026-12-29, trimmed; `grouped-parity.json` pairs each filter's plain
 * answer with its measured one.
 * @module services/openalex/grouped-measures.test
 */

import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOpenAlexService, initOpenAlexService } from '@/services/openalex/openalex-service.js';
import type { AnalyzeParams, EntityType, WorksView } from '@/services/openalex/types.js';
import parity from '../../helpers/grouped-parity.json' with { type: 'json' };

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ apiKey: 'test-key', mailto: '', baseUrl: 'https://api.openalex.org' }),
}));

type Json = Record<string, unknown>;
interface Sent {
  body: Json | undefined;
  method: string;
  path: string;
  query: string;
}

/** OpenAlex's own names for the aliases these tests send, as `POST /query` answers them. */
const COLUMNS: Record<string, string> = {
  is_oa: 'open_access.is_oa',
  journal: 'primary_location.source.id',
};

const PLOS_2023 = [
  { column_id: 'primary_location.source.id', value: 'S202381698' },
  { column_id: 'publication_year', value: 2023 },
];
const PLOS_FILTERS = { 'primary_location.source.id': 'S202381698', publication_year: '2023' };

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Promise.resolve(Response.json(body, { status, headers }));

/** A refusal in the form the query endpoints send: an echo of the query, then what is wrong. */
const refusal = (type: string, message: string, location: string | null, echo: Json = {}) =>
  reply(
    {
      oqo: echo,
      validation: { valid: false, errors: [{ type, message, location }], warnings: [] },
    },
    400,
  );

/** A request that never answers, until its own timeout or the call's deadline ends it. */
const hang = (init: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });

/** Every request the call sends, answered by what it is. */
let sent: Sent[];
let urls: URL[];
let answers: {
  /** `POST /query` with a query object. */
  check: (
    oqo: { calculate?: { column_id?: string; measure: string }[] },
    init: RequestInit,
  ) => Promise<Response>;
  /** `GET /<entity_type>`. */
  plain: () => Promise<Response>;
  /** `POST /`. */
  run: (init: RequestInit) => Promise<Response>;
  /** `POST /query` with a list URL. */
  translate: () => Promise<Response>;
};

/** An answer of `POST /`: `keys` are OpenAlex's own names for the statistics, after the count. */
function measured(
  keys: string[],
  group_by: unknown[],
  { all = {}, ...meta }: { all?: Json } & Json = {},
) {
  return () =>
    reply(
      {
        meta: {
          count: 14872,
          groups_count: group_by.length,
          more_groups: false,
          next_cursor: null,
          measures: ['count', ...keys].map((key) => ({ key })),
          ...meta,
        },
        summary: { all: { key: 'all', count: 14872, ...all } },
        group_by,
        results: [],
      },
      200,
      {
        'x-ratelimit-limit-usd': '1',
        'x-ratelimit-remaining-usd': '0.5',
        'x-ratelimit-cost-usd': '0.0001',
        'x-ratelimit-reset': '3600',
      },
    );
}

beforeEach(() => {
  sent = [];
  urls = [];
  answers = {
    plain: () => reply({ meta: { count: 0 }, group_by: [] }),
    translate: () => reply({ oqo: { get_rows: 'works', filter_rows: PLOS_2023 } }),
    check: (oqo) =>
      reply({
        oqo: {
          ...oqo,
          calculate: oqo.calculate?.map((m) =>
            m.column_id === undefined
              ? m
              : { ...m, column_id: COLUMNS[m.column_id] ?? m.column_id },
          ),
        },
      }),
    run: measured([], []),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: URL | string, init: RequestInit = {}) => {
      const url = new URL(String(input));
      url.searchParams.delete('api_key');
      const body = init.body === undefined ? undefined : (JSON.parse(String(init.body)) as Json);
      urls.push(url);
      sent.push({
        method: init.method ?? 'GET',
        path: url.pathname,
        query: decodeURIComponent(url.search.slice(1).replaceAll('+', ' ')),
        body,
      });
      if (url.pathname === '/') return answers.run(init);
      if (url.pathname !== '/query') return answers.plain();
      return body?.oxurl === undefined
        ? answers.check(body?.oqo as Json, init)
        : answers.translate();
    }),
  );
  initOpenAlexService();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const analyze = (params: Partial<AnalyzeParams>, ctx = createMockContext()) =>
  getOpenAlexService().analyze(
    { entityType: 'works', groupBy: 'type', perPage: 200, ...params },
    ctx,
  );

/** The one priced request, `POST /`. */
function priced(): { oqo: Json; query: string } {
  const runs = sent.filter(({ path }) => path === '/');
  expect(runs).toHaveLength(1);
  return { oqo: runs[0]?.body?.oqo as Json, query: runs[0]?.query ?? '' };
}

const MEDIAN = { field: 'fwci', stat: 'median' } as const;
const TOP_10 = {
  field: 'citation_normalized_percentile.is_in_top_10_percent',
  stat: 'percent',
} as const;

describe('the route a call takes', () => {
  /** Each request in full, as the release before `measures` sent it. */
  it.each<[label: string, params: Partial<AnalyzeParams>, query: string]>([
    ['one field', {}, 'group_by=type&per_page=200'],
    [
      'filters and a works view',
      { filters: PLOS_FILTERS, corpus: 'all', includePulled: true, includeParts: false },
      'group_by=type&filter=primary_location.source.id:S202381698,publication_year:2023&corpus=all&include_pulled=true&include_parts=false&per_page=200',
    ],
    [
      'a ranking by a mean',
      { rankBy: { field: 'fwci', stat: 'mean' } },
      'group_by=type&per_page=200&sort=fwci.mean:desc',
    ],
    ['a key walk', { order: 'key' }, 'group_by=type&per_page=200&cursor=*'],
    ['a later page', { cursor: 'IkFGIg==' }, 'group_by=type&per_page=200&cursor=IkFGIg=='],
    [
      'several fields by key, with the unknown groups',
      { groupBy: 'publication_year,type', order: 'key', includeUnknown: true },
      'group_by=publication_year:include_unknown,type:include_unknown&per_page=200&sort=key:asc',
    ],
    ['an empty list of measures', { measures: [] }, 'group_by=type&per_page=200'],
  ])('sends %s as the plain group_by it always was', async (_label, params, query) => {
    await analyze(params);
    expect(sent).toEqual([{ method: 'GET', path: '/works', query, body: undefined }]);
  });

  it.each<[label: string, params: Partial<AnalyzeParams>]>([
    ['measures', { measures: [MEDIAN] }],
    ['a minimum size', { minCount: 1 }],
    ['a ranking by a median', { rankBy: MEDIAN }],
    ['a ranking by a percentage', { rankBy: TOP_10 }],
    [
      'a ranking by a mean beside a minimum size',
      { rankBy: { field: 'fwci', stat: 'mean' }, minCount: 5 },
    ],
  ])('runs %s through the query object', async (_label, params) => {
    const names = [...(params.measures ?? []), ...(params.rankBy ? [params.rankBy] : [])].map(
      ({ field, stat }) => `${stat}_${field.replaceAll('.', '_')}`,
    );
    const values = Object.fromEntries(names.map((name) => [name, 1]));
    answers.run = measured(names, [{ key: 'a', key_display_name: 'a', count: 9, ...values }], {
      all: values,
    });
    await analyze(params);
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(
      names.length > 0 ? ['POST /query', 'POST /'] : ['POST /'],
    );
  });
});

describe('the query', () => {
  const PLOS_ROW = {
    key: 'https://openalex.org/countries/US',
    key_display_name: 'United States',
    count: 3485,
    median_fwci: 1.1417,
    percent_citation_normalized_percentile_is_in_top_10_percent: 19.9139,
  };

  it('translates the filters, checks the fields, and groups at one price', async () => {
    answers.run = measured(
      ['median_fwci', 'percent_citation_normalized_percentile_is_in_top_10_percent'],
      [PLOS_ROW],
      {
        all: {
          median_fwci: 1.1758,
          percent_citation_normalized_percentile_is_in_top_10_percent: 20.6495,
        },
      },
    );
    const ctx = createMockContext();
    const result = await analyze(
      {
        groupBy: 'authorships.countries',
        filters: PLOS_FILTERS,
        measures: [MEDIAN, TOP_10],
        minCount: 200,
        rankBy: MEDIAN,
      },
      ctx,
    );

    const group_by = [
      {
        column_id: 'authorships.countries',
        where: { measure: 'count', operator: '>=', value: 200 },
      },
    ];
    const calculate = [
      { measure: 'count' },
      { measure: 'median', column_id: 'fwci' },
      { measure: 'percent', column_id: 'citation_normalized_percentile.is_in_top_10_percent' },
    ];
    expect(sent).toHaveLength(3);
    expect(sent).toContainEqual({
      method: 'POST',
      path: '/query',
      query: '',
      body: {
        oxurl: '/works?filter=primary_location.source.id%3AS202381698%2Cpublication_year%3A2023',
      },
    });
    expect(sent).toContainEqual({
      method: 'POST',
      path: '/query',
      query: '',
      body: {
        oqo: { get_rows: 'works', group_by: [{ column_id: 'authorships.countries' }], calculate },
      },
    });
    expect(sent[2]).toEqual({
      method: 'POST',
      path: '/',
      query: 'per_page=200',
      body: {
        oqo: {
          get_rows: 'works',
          filter_rows: PLOS_2023,
          group_by,
          calculate,
          sort_by: [{ column_id: 'median_fwci', direction: 'desc' }],
        },
      },
    });
    expect(result).toEqual({
      meta: { count: 14872, groups_count: 1, next_cursor: null },
      groups: [
        {
          key: 'https://openalex.org/countries/US',
          key_display_name: 'United States',
          count: 3485,
          metric: { name: 'median_fwci', value: 1.1417 },
          measures: {
            median_fwci: 1.1417,
            percent_citation_normalized_percentile_is_in_top_10_percent: 19.9139,
          },
        },
      ],
      summary: {
        median_fwci: 1.1758,
        percent_citation_normalized_percentile_is_in_top_10_percent: 20.6495,
      },
      coverage: { cutLists: 0, estimated: false, omittedGroups: 0, partialNesting: false },
    });
    expect((getEnrichment(ctx).budget as { costUsd: number }).costUsd).toBe(0.0001);
  });

  /**
   * The check has no filters, so OpenAlex estimates it over the whole catalog, and refused a minimum
   * size there on institutions, authors, sources, funders, and keywords ("estimated at 85 seconds")
   * whatever set the call was about. The fields alone it accepts (live, 2026-12-29).
   */
  it('leaves the minimum size out of the check, which OpenAlex would refuse as too slow', async () => {
    const accept = answers.check;
    answers.check = (oqo, init) =>
      JSON.stringify(oqo).includes('where')
        ? refusal('query_too_slow', 'This query is estimated at 85 seconds.', null)
        : accept(oqo, init);
    answers.run = measured(['median_fwci'], [], { all: { median_fwci: 1 } });
    await analyze({
      groupBy: 'authorships.institutions.id,repository',
      minCount: 50,
      rankBy: MEDIAN,
      filters: PLOS_FILTERS,
    });
    expect(priced().oqo.group_by).toMatchObject([
      { where: { measure: 'count', operator: '>=', value: 50 } },
      { where: { join: 'and' } },
    ]);
  });

  it('puts the corpus in the translation and the other view switches on the priced request', async () => {
    await analyze({ minCount: 5, corpus: 'all', includePulled: true, includeParts: false });
    expect(sent.map(({ body }) => body?.oxurl)).toEqual(['/works?corpus=all', undefined]);
    expect(priced().query).toBe('include_pulled=true&include_parts=false&per_page=200');
  });

  /** A sort by the name the caller used is refused: "'percent_is_oa' is not a sortable column". */
  it("ranks an alias by OpenAlex's name for it, and returns it under the caller's", async () => {
    answers.run = measured(
      ['percent_open_access_is_oa'],
      [{ key: 'green', key_display_name: 'green', count: 3724, percent_open_access_is_oa: 100 }],
      { all: { percent_open_access_is_oa: 80.3655 } },
    );
    const result = await analyze({ rankBy: { field: 'is_oa', stat: 'percent' } });
    expect(priced().oqo.sort_by).toEqual([
      { column_id: 'percent_open_access_is_oa', direction: 'desc' },
    ]);
    expect(result.groups[0]?.metric).toEqual({ name: 'percent_is_oa', value: 100 });
    expect(result.groups[0]).not.toHaveProperty('measures');
    expect(result.summary).toEqual({ percent_is_oa: 80.3655 });
  });

  it('asks once for a statistic that is both measured and ranked by, or repeated', async () => {
    answers.run = measured(['median_fwci'], [], { all: { median_fwci: 1 } });
    await analyze({ measures: [MEDIAN, MEDIAN], rankBy: MEDIAN });
    expect(priced().oqo.calculate).toEqual([
      { measure: 'count' },
      { measure: 'median', column_id: 'fwci' },
    ]);
  });

  it.each<[label: string, params: Partial<AnalyzeParams>, sort: unknown, query: string]>([
    ['count', {}, [{ column_id: 'count', direction: 'desc' }], 'per_page=3'],
    ['key on one field', { order: 'key' }, undefined, 'per_page=3&cursor=*'],
    ['a cursor', { cursor: 'g1.IkFGIg' }, undefined, 'per_page=3&cursor=g1.IkFGIg'],
    [
      'key on several fields',
      { order: 'key', groupBy: 'type,publication_year' },
      [{ column_id: 'key', direction: 'asc' }],
      'per_page=200',
    ],
    [
      'key on a true/false field, which has no walk',
      { order: 'key', groupBy: 'is_oa' },
      [{ column_id: 'count', direction: 'desc' }],
      'per_page=3',
    ],
    [
      'a cursor on a continent, which is not sent',
      { cursor: 'g1.IkFGIg', groupBy: 'authorships.institutions.continent' },
      [{ column_id: 'count', direction: 'desc' }],
      'per_page=3',
    ],
  ])('orders the groups by %s', async (_label, params, sort, query) => {
    await analyze({ minCount: 2, perPage: 3, ...params });
    expect(priced().oqo.sort_by).toEqual(sort);
    expect(priced().query).toBe(query);
  });

  it('refuses a cursor on several fields before a request, since OpenAlex would ignore it', async () => {
    await expect(
      analyze({ minCount: 2, groupBy: 'type,publication_year', cursor: '*' }),
    ).rejects.toMatchObject({ data: { reason: 'upstream_invalid_params_other' } });
    expect(sent).toEqual([]);
  });

  /**
   * A plain `group_by=journal` counts only the works in a journal (60,901 of a topic's 123,227), and
   * `repository` only those with a copy in one (63,346). Without the filter, `meta.count`, the
   * summary, and the groups of an outer field covered every work.
   */
  it('counts the works that a plain group_by of journal or repository counts', async () => {
    await analyze({ minCount: 2, groupBy: 'publication_year,journal', filters: PLOS_FILTERS });
    expect(priced().oqo.filter_rows).toEqual([
      ...PLOS_2023,
      { column_id: 'primary_location.source.type', value: 'journal' },
    ]);

    sent = [];
    await analyze({ minCount: 2, groupBy: 'repository' });
    expect(priced().oqo.filter_rows).toEqual([
      { column_id: 'locations.source.type', value: 'repository' },
    ]);

    // Only works have either field, so the refusal elsewhere names what the caller sent.
    sent = [];
    answers.translate = () => reply({ oqo: { get_rows: 'authors' } });
    await analyze({ entityType: 'authors', minCount: 2, groupBy: 'journal' });
    expect(priced().oqo).not.toHaveProperty('filter_rows');
  });

  /**
   * A work has one primary source, so the filter leaves `journal` nothing but journals, and a
   * condition on the type would double the price. Its other locations can be of any type.
   */
  it('keeps repository groups to repositories, and journal groups by the filter alone', async () => {
    await analyze({ minCount: 2, groupBy: 'journal,repository' });
    const floor = { measure: 'count', operator: '>=', value: 2 };
    expect(priced().oqo.group_by).toEqual([
      { column_id: 'journal', where: floor },
      {
        column_id: 'repository',
        where: { join: 'and', filters: [floor, { column_id: 'type', value: 'repository' }] },
      },
    ]);
  });

  it('sends the type condition alone without a minimum size', async () => {
    answers.run = measured(['median_fwci'], [], { all: { median_fwci: 1 } });
    await analyze({ measures: [MEDIAN], groupBy: 'repository' });
    expect(priced().oqo.group_by).toEqual([
      { column_id: 'repository', where: { column_id: 'type', value: 'repository' } },
    ]);
  });
});

/**
 * Each filter as both routes answered it live: the string this server builds, the query object
 * OpenAlex translated it to, and the first three groups of each answer.
 */
describe('filters mean what they mean in a plain group_by', () => {
  it.each(parity.map((entry) => [entry.label, entry] as const))('%s', async (_label, entry) => {
    const params: Partial<AnalyzeParams> = {
      entityType: entry.entityType as EntityType,
      groupBy: entry.groupBy,
      filters: entry.filters as unknown as Record<string, string>,
      ...(entry.view && {
        corpus: entry.view.corpus as WorksView['corpus'],
        includePulled: entry.view.include_pulled === 'true',
        includeParts: entry.view.include_parts === 'true',
      }),
    };
    answers.plain = () => reply({ meta: { count: entry.count }, group_by: entry.plain });
    answers.translate = () => reply({ oqo: entry.oqo });
    answers.run = measured(
      entry.measures.slice(1).map(({ key }) => key),
      entry.measured,
      { count: entry.count, all: entry.summary as Json },
    );

    const plain = await analyze(params);
    expect(urls[0]?.searchParams.get('filter')).toBe(entry.filter);

    sent = [];
    const measures = entry.calculate.map(({ column_id, measure }) => ({
      field: column_id,
      stat: measure as 'percent' | 'median',
    }));
    const result = await analyze({ ...params, measures, ...(!measures.length && { minCount: 1 }) });
    const oxurl = sent.map(({ body }) => body?.oxurl).find((url) => url !== undefined);
    const translated = new URL(String(oxurl), 'https://api.openalex.org');
    expect(translated.pathname).toBe(`/${entry.entityType}`);
    expect(translated.searchParams.get('filter')).toBe(entry.filter);
    expect(translated.searchParams.get('corpus')).toBe(entry.view?.corpus ?? null);
    expect(priced().oqo).toMatchObject(entry.oqo);
    expect(priced().query).toBe(
      entry.view ? 'include_pulled=true&include_parts=true&per_page=200' : 'per_page=200',
    );

    expect(result.meta.count).toBe(plain.meta.count);
    expect(plain.groups).toHaveLength(entry.plain.length);
    expect(result.groups.map(({ measures: _measures, ...group }) => group)).toEqual(plain.groups);
  });
});

describe('the groups', () => {
  /** The last field's groups are leaves; `null` is a group with no value, `0` such a group's sum. */
  it('reads numbers, dates, nulls, and zeros as OpenAlex sent them', async () => {
    const all = { median_fwci: 1.1758, sum_fwci: 28774.8598, max_publication_date: '2023-12-29' };
    answers.run = measured(
      ['median_fwci', 'sum_fwci', 'max_publication_date'],
      [
        {
          key: 'https://openalex.org/types/erratum',
          key_display_name: 'erratum',
          count: 231,
          median_fwci: null,
          sum_fwci: 0,
          max_publication_date: '2023-12-29',
        },
      ],
      { all },
    );
    const result = await analyze({
      measures: [
        MEDIAN,
        { field: 'fwci', stat: 'sum' },
        { field: 'publication_date', stat: 'max' },
      ],
    });
    expect(result.groups[0]?.measures).toEqual({
      median_fwci: null,
      sum_fwci: 0,
      max_publication_date: '2023-12-29',
    });
    expect(result.summary).toEqual({
      median_fwci: 1.1758,
      sum_fwci: 28774.8598,
      max_publication_date: '2023-12-29',
    });
  });

  /** The plain route's labels of the same groups are `true` and `false`, and null for an award. */
  it.each([
    ['is_retracted', 'false', 'not retracted', 'false'],
    ['has_content.pdf', 'true', 'PDF-linked', 'true'],
    ['awards.id', 'https://openalex.org/G1011095709', 'https://openalex.org/G1011095709', null],
    [
      'ids.openalex',
      'https://openalex.org/W4313639336',
      'https://openalex.org/W4313639336',
      'https://openalex.org/W4313639336',
    ],
    ['language', 'https://openalex.org/languages/en', 'Eng&amp;lish', 'Eng&lish'],
  ])('labels a %s group as a plain group_by does', async (groupBy, key, sentLabel, label) => {
    answers.run = measured([], [{ key, key_display_name: sentLabel, count: 2 }]);
    const { groups } = await analyze({ groupBy, minCount: 1 });
    expect(groups).toEqual([{ key, key_display_name: label, count: 2 }]);
  });

  const row = (key: string, count: number, groups?: unknown[]) => ({
    key,
    key_display_name: key,
    count,
    ...(groups && { groups }),
  });

  /** OpenAlex answers a size condition on either kind of field with HTTP 500. */
  it.each([
    ['open_access.is_oa', [row('true', 900), row('false', 3)], ['true']],
    [
      'authorships.institutions.continent',
      [row('Q48', 6017), row('Q46', 1000), row('Q18', 748)],
      ['Q48', 'Q46'],
    ],
  ])('applies the minimum size to %s groups itself', async (groupBy, rows, kept) => {
    answers.run = measured([], rows);
    const { coverage, groups, meta } = await analyze({ groupBy, minCount: 1000 - 100 });
    expect(priced().oqo.group_by).toEqual([{ column_id: groupBy }]);
    expect(groups.map(({ key }) => key)).toEqual(kept);
    expect(meta.groups_count).toBe(kept.length);
    expect(coverage?.omittedGroups).toBe(0);
  });

  it('applies it at the level such a field is on, keeping a parent that passes', async () => {
    answers.run = measured(
      [],
      [
        row('article', 13618, [row('true', 13618), row('false', 13160)]),
        row('retraction', 153, [row('true', 151), row('false', 2)]),
        row('erratum', 101, [row('false', 99), row('true', 66)]),
      ],
    );
    const { groups } = await analyze({
      groupBy: 'type,authorships.is_corresponding',
      minCount: 100,
    });
    expect(priced().oqo.group_by).toEqual([
      { column_id: 'type', where: { measure: 'count', operator: '>=', value: 100 } },
      { column_id: 'authorships.is_corresponding' },
    ]);
    expect(groups.map((g) => [g.key, g.groups?.map(({ key }) => key)])).toEqual([
      ['article', ['true', 'false']],
      ['retraction', ['true']],
      ['erratum', []],
    ]);
  });
});

describe('what the page leaves out', () => {
  const rows = (prefix: string, n: number, groups?: (i: number) => unknown[]) =>
    Array.from({ length: n }, (_, i) => ({
      key: `${prefix}${i}`,
      key_display_name: `${prefix}${i}`,
      count: 100 - i,
      ...(groups && { groups: groups(i) }),
    }));

  it('cuts every level of a several-field answer to per_page and counts the cuts', async () => {
    answers.run = measured(
      [],
      rows('a', 5, (i) => rows(`b${i}-`, i === 1 ? 2 : 3, (j) => rows('c', j + 1))),
    );
    const { coverage, groups, meta } = await analyze({
      groupBy: 'publication_year,type,language',
      minCount: 1,
      perPage: 2,
    });
    expect(groups.map((g) => g.key)).toEqual(['a0', 'a1']);
    expect(groups.map((g) => g.groups?.map(({ key }) => key))).toEqual([
      ['b0-0', 'b0-1'],
      ['b1-0', 'b1-1'],
    ]);
    expect(groups[0]?.groups?.[1]?.groups).toHaveLength(2);
    expect(meta.groups_count).toBe(2);
    // a0's list of three; no third-level list of a kept group holds more than two.
    expect(coverage).toEqual({
      cutLists: 1,
      estimated: false,
      omittedGroups: 3,
      partialNesting: false,
    });
  });

  it('counts the cut lists of the third level', async () => {
    answers.run = measured(
      [],
      rows('a', 1, () => rows('b', 2, () => rows('c', 3))),
    );
    const { coverage } = await analyze({ groupBy: 'x,y,z', minCount: 1, perPage: 2 });
    expect(coverage).toEqual({
      cutLists: 2,
      estimated: false,
      omittedGroups: 0,
      partialNesting: false,
    });
  });

  it.each([
    [81_899, 81_897],
    [null, null],
  ])(
    'reports a several-field answer OpenAlex cut short (%s groups in all)',
    async (total, omitted) => {
      answers.run = measured(
        [],
        rows('a', 2, () => rows('b', 1)),
        {
          more_groups: true,
          groups_count: total,
        },
      );
      const { coverage } = await analyze({ groupBy: 'authorships.author.id,type', minCount: 1 });
      expect(coverage).toEqual({
        cutLists: 0,
        estimated: true,
        omittedGroups: omitted,
        partialNesting: true,
      });
    },
  );

  /**
   * The total beside `more_groups: true` is OpenAlex's estimate: it said 605 of a list whose walk
   * holds 606 (live, 2026-12-29). So it can be at or under the groups already here, which then says
   * nothing of how many are missing.
   */
  it.each([
    ['more groups', { more_groups: true, groups_count: 177 }, 174],
    ['more groups and no total', { more_groups: true, groups_count: null }, null],
    [
      'more groups and a total no larger than the page',
      { more_groups: true, groups_count: 3 },
      null,
    ],
    ['more groups and a total under the page', { more_groups: true, groups_count: 2 }, null],
    ['a full page and no more', { more_groups: false, groups_count: 3 }, 0],
    ['a full page and no more, without a total', { more_groups: false, groups_count: null }, 0],
  ])('takes %s from OpenAlex on one field', async (_label, meta, omittedGroups) => {
    answers.run = measured([], rows('a', 3), meta);
    const { coverage } = await analyze({ minCount: 1, perPage: 3 });
    expect(coverage).toEqual({
      cutLists: 0,
      estimated: meta.more_groups,
      omittedGroups,
      partialNesting: false,
    });
  });

  it('claims nothing about a key walk, whose next_cursor says whether more follows', async () => {
    answers.run = measured([], rows('a', 3), {
      more_groups: true,
      groups_count: 177,
      next_cursor: 'g1.IkFGIg',
    });
    const result = await analyze({ minCount: 1, perPage: 3, order: 'key' });
    expect(result).not.toHaveProperty('coverage');
    expect(result.meta.next_cursor).toBe('g1.IkFGIg');
  });

  it('passes on an answer OpenAlex stopped early', async () => {
    answers.run = measured([], rows('a', 1), { timed_out: true });
    expect((await analyze({ minCount: 1 })).meta.timed_out).toBe(true);
  });
});

describe('failures', () => {
  const paths = () => sent.map(({ path }) => path);
  const one = { key: 'a', key_display_name: 'a', count: 1 };

  /** All are filters a plain group_by takes. */
  it.each([
    [
      'cited_by_count',
      '!0..10',
      'invalid_value_type',
      "Value '0-10' does not match the type 'number' of column 'cited_by_count'",
    ],
    [
      'authorships.institutions.continent',
      'africa',
      'invalid_value',
      "Value 'africa' is not a valid continents code for column 'authorships.institutions.continent'. Did you mean 'q15'?",
    ],
    [
      'publication_year',
      '2010..2012|2020',
      'invalid_value_type',
      "Value '2010-2012' does not match the type 'number' of column 'publication_year'",
    ],
    [
      'sustainable_development_goals.id',
      'https://metadata.un.org/sdg/3',
      'invalid_value',
      "Value 'https://metadata.un.org/sdg/3' is not a valid sdgs code for column 'sustainable_development_goals.id'.",
    ],
  ])(
    'never groups without a %s filter OpenAlex cannot translate',
    async (key, value, type, message) => {
      answers.translate = () => refusal(type, message, 'filter_rows[0].value');
      await expect(
        analyze({ filters: { [key]: value }, measures: [MEDIAN] }),
      ).rejects.toMatchObject({ message, data: { reason: 'filter_not_translated' } });
      expect(paths()).toEqual(['/query', '/query']);
    },
  );

  it.each([
    [{ field: 'fwci', stat: 'percent' }, "'percent' takes a yes/no column; 'fwci' isn't one."],
    [{ field: 'zzbogus', stat: 'median' }, "'median' takes a number column; 'zzbogus' isn't one."],
  ] as const)(
    'refuses %j before the priced request, however long the filters are',
    async (measure, message) => {
      const ids = Array.from({ length: 2_000 }, (_, i) => `W${4_000_000_000 + i}`);
      answers.translate = () =>
        reply({
          oqo: {
            get_rows: 'works',
            filter_rows: ids.map((value) => ({ column_id: 'ids.openalex', value })),
          },
        });
      answers.check = (oqo) =>
        refusal('invalid_measure', message, 'calculate[1].column_id', oqo as Json);
      await expect(
        analyze({ filters: { openalex: ids.join('|') }, measures: [measure] }),
      ).rejects.toMatchObject({ message, data: { reason: 'upstream_invalid_measure' } });
      expect(paths()).not.toContain('/');
    },
  );

  it('keeps the reason of a filter key OpenAlex does not know', async () => {
    answers.translate = () =>
      refusal('invalid_column', "'zzbogus' is not a valid column.", 'filter_rows[0].column_id');
    await expect(analyze({ filters: { zzbogus: '1' }, minCount: 2 })).rejects.toMatchObject({
      data: { reason: 'upstream_invalid_params' },
    });
    expect(paths()).toEqual(['/query']);
  });

  it('names a group_by field OpenAlex computes nothing over', async () => {
    const message = "Splitting by locations.version isn't available in calculations yet.";
    answers.run = () =>
      reply(
        { error: 'split_not_available', message, fix: 'Group by it without a calculation.' },
        400,
      );
    await expect(analyze({ groupBy: 'version', measures: [MEDIAN] })).rejects.toMatchObject({
      message,
      data: { reason: 'upstream_unmeasured_group_by' },
    });
  });

  it('sends a query OpenAlex stopped at 11 seconds once, and not as a timeout', async () => {
    const message =
      'This query ran past the 11-second limit while calculating the groups, so it was stopped.';
    answers.run = () =>
      reply({ error: 'query_too_slow', message, fix: 'Narrow it.', oqo: {} }, 400);
    await expect(analyze({ measures: [MEDIAN] })).rejects.toMatchObject({
      message,
      data: { reason: 'query_too_slow' },
    });
    expect(paths()).toEqual(['/query', '/']);
  });

  it.each([
    ['a group', { ...one, mean_fwci: 2 }, { median_fwci: 1 }],
    ['the summary', { ...one, median_fwci: 1 }, {}],
  ])('fails on an answer that lacks the statistic on %s', async (_label, group, all) => {
    vi.useFakeTimers();
    answers.run = measured(['median_fwci'], [group], { all });
    await expect(analyze({ measures: [MEDIAN] })).rejects.toMatchObject({
      data: { reason: 'upstream_unavailable' },
    });
  });

  it('fails on an answer in the shape of a list', async () => {
    answers.run = () => reply({ meta: { count: 1 }, results: [] });
    await expect(analyze({ minCount: 2 })).rejects.toMatchObject({
      data: { reason: 'upstream_missing_group_by' },
    });
  });

  /** Settles by 45 seconds, inside the 60 an MCP client waits, however slow each request is. */
  it.each([
    ['the check hangs', Number.POSITIVE_INFINITY, false],
    ['the check answers on its third attempt and the groups hang', 3, true],
  ])('ends within one deadline when %s', async (_label, answersOn, grouped) => {
    vi.useFakeTimers();
    let attempts = 0;
    answers.check = (oqo, init) => {
      attempts += 1;
      return attempts < answersOn ? hang(init) : reply({ oqo });
    };
    answers.run = hang;
    const startedAt = Date.now();
    let settledAt = 0;
    const call = analyze({ measures: [MEDIAN] }).finally(() => {
      settledAt = Date.now();
    });
    const failed = expect(call).rejects.toMatchObject({ data: { reason: 'upstream_timeout' } });
    await vi.runAllTimersAsync();
    await failed;
    expect(settledAt - startedAt).toBe(45_000);
    expect(paths().includes('/')).toBe(grouped);
  });
});
