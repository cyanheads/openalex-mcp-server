/**
 * @fileoverview openalex_analyze_trends with measures, a minimum group size, or a median or percent
 * ranking, through the real service: what the caller reads on both surfaces, and what each notice
 * says in every state such a page can be in. The answers are live captures of 2026-12-29, trimmed.
 * (gh #193)
 * @module tests/mcp-server/tools/definitions/analyze-trends-measures.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bulletTree } from '../../../helpers/markdown.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';
import { quotedNotice, textOf } from '../../../helpers/tool-result.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiKey: 'test-key',
    baseUrl: 'https://api.openalex.org',
    mailto: '',
    filterStringInput: true,
    clampPerPage: true,
    filterRecordRepair: true,
    selectStringInput: true,
    blankOptionalEnum: true,
  }),
}));

const { initOpenAlexService } = await import('@/services/openalex/openalex-service.js');
const { analyzeTrendsTool } = await import('@/mcp-server/tools/definitions/analyze-trends.tool.js');

type Json = Record<string, unknown>;
interface Row extends Json {
  count: number;
  groups?: Row[];
  key: string;
}
interface Structured {
  budget?: { costUsd: number };
  echo: string;
  groups: Row[];
  meta: Json;
  notice?: string;
  summary?: Json[];
}

/** The groups and `meta` of the priced answer, and whatever `summary.all` holds beside the count. */
interface Answer {
  all?: Json;
  meta?: Json;
  rows: Row[];
}

let requests: { body: Json | undefined; url: URL }[];
let respond: (url: URL, body: Json | undefined) => Response;

const COST = {
  'x-ratelimit-limit-usd': '1',
  'x-ratelimit-remaining-usd': '0.5',
  'x-ratelimit-cost-usd': '0.0001',
  'x-ratelimit-reset': '3600',
};

/** OpenAlex's names for the statistics of a query, an alias resolved. */
function keysOf(oqo: { calculate?: { column_id?: string; measure: string }[] }): string[] {
  return (oqo.calculate ?? []).map(({ column_id, measure }) =>
    column_id
      ? `${measure}_${column_id.replace(/^is_oa$/, 'open_access.is_oa').replaceAll('.', '_')}`
      : measure,
  );
}

function answering({ all = {}, meta = {}, rows }: Answer): typeof respond {
  return (url, body) => {
    const oqo = (body?.oqo ?? { get_rows: 'works' }) as Parameters<typeof keysOf>[0];
    if (url.pathname === '/query') return Response.json({ oqo });
    return Response.json(
      {
        meta: {
          count: 14872,
          groups_count: rows.length,
          more_groups: false,
          next_cursor: null,
          measures: keysOf(oqo).map((key) => ({ key })),
          ...meta,
        },
        summary: { all: { key: 'all', count: 14872, ...all } },
        group_by: rows,
        results: [],
      },
      { headers: COST },
    );
  };
}

beforeEach(() => {
  requests = [];
  respond = answering({ rows: [] });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? (JSON.parse(String(init.body)) as Json) : undefined;
      requests.push({ url, body });
      return Promise.resolve(respond(url, body));
    }),
  );
  initOpenAlexService();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function call(args: Json) {
  const result = await runToolContract(analyzeTrendsTool, {
    entity_type: 'works',
    group_by: 'type',
    ...args,
  } as never);
  const text = textOf(result);
  return { result, text, structured: result.structuredContent as unknown as Structured };
}

/** A call that succeeds, whose notice must reach both surfaces. */
async function analyze(args: Json, answer: Answer) {
  respond = answering(answer);
  const { result, structured, text } = await call(args);
  expect(result.isError, text).toBeFalsy();
  if (structured.notice !== undefined) {
    expect(quotedNotice(text).quoted).toBe(structured.notice);
  }
  const [body = ''] = text.split(/\n+\*\*(?:Budget|Query):\*\*/);
  return { ...structured, text, body };
}

const row = (key: string, count: number, values: Json = {}, groups?: Row[]): Row => ({
  key,
  key_display_name: key,
  count,
  ...values,
  ...(groups && { groups }),
});

const MEDIAN = { field: 'fwci', stat: 'median' };
const TOP_10 = {
  field: 'citation_normalized_percentile.is_in_top_10_percent',
  stat: 'percent',
};
const TOP_10_KEY = 'percent_citation_normalized_percentile_is_in_top_10_percent';
const APC = { field: 'apc_paid.value_usd', stat: 'sum' };

describe('the questions of gh #193', () => {
  it('compares countries by a median and a percentage, small ones left out', async () => {
    const { body, budget, echo, groups, meta, notice, summary } = await analyze(
      {
        group_by: 'authorships.countries',
        filters: { 'primary_location.source.id': 'S202381698', publication_year: '2023' },
        measures: [MEDIAN, TOP_10],
        min_count: 200,
      },
      {
        all: { median_fwci: 1.1758, [TOP_10_KEY]: 20.6495 },
        rows: [
          {
            key: 'https://openalex.org/countries/US',
            key_display_name: 'United States',
            count: 3485,
            median_fwci: 1.1417,
            [TOP_10_KEY]: 19.9139,
          },
          {
            key: 'https://openalex.org/countries/CN',
            key_display_name: 'China',
            count: 2256,
            median_fwci: 1.0571,
            [TOP_10_KEY]: 19.3706,
          },
        ],
      },
    );
    expect(meta).toEqual({ count: 14872, groups_count: 2, next_cursor: null, min_count: 200 });
    expect(groups[0]).toEqual({
      key: 'https://openalex.org/countries/US',
      key_display_name: 'United States',
      count: 3485,
      measures: { median_fwci: 1.1417, [TOP_10_KEY]: 19.9139 },
    });
    expect(summary).toEqual({ median_fwci: 1.1758, [TOP_10_KEY]: 20.6495 });
    expect(budget?.costUsd).toBe(0.0001);
    expect(body).toBe(
      `14872 total entities across 2 groups of 200 or more entities on this page:\n\nWhole filtered set: median_fwci 1.1758 · ${TOP_10_KEY} 20.6495\n\nUnited States (https://openalex.org/countries/US): 3485 · median_fwci 1.1417 · ${TOP_10_KEY} 19.9139\nChina (https://openalex.org/countries/CN): 2256 · median_fwci 1.0571 · ${TOP_10_KEY} 19.3706`,
    );
    expect(echo).toContain(
      `measures=[{"field":"fwci","stat":"median"},{"field":"${TOP_10.field}","stat":"percent"}] | min_count=200`,
    );
    // No group that reaches the minimum is left out, so only the field's own cap needs saying.
    expect(notice).toMatch(/^OpenAlex builds authorships\.countries groups from only/);
  });

  it('ranks publishers by what was paid, once in the text though both surfaces hold it', async () => {
    const { body, groups, notice } = await analyze(
      {
        group_by: 'primary_location.source.host_organization',
        measures: [APC],
        rank_by: APC,
        per_page: 2,
      },
      {
        all: { sum_apc_paid_value_usd: 13568944.8388 },
        meta: { count: 12804, groups_count: 374, more_groups: true },
        rows: [
          {
            key: 'https://openalex.org/P4310319908',
            key_display_name: 'Nature Portfolio',
            count: 806,
            sum_apc_paid_value_usd: 3234366.4396,
          },
          {
            key: 'https://openalex.org/P4310320990',
            key_display_name: 'Elsevier BV',
            count: 1270,
            sum_apc_paid_value_usd: 1627568.2292,
          },
        ],
      },
    );
    expect(groups[0]).toMatchObject({
      metric: { name: 'sum_apc_paid_value_usd', value: 3234366.4396 },
      measures: { sum_apc_paid_value_usd: 3234366.4396 },
    });
    expect(body).toBe(
      '12804 total entities across 2 groups on this page, ranked by sum_apc_paid_value_usd, descending:\n\nWhole filtered set: sum_apc_paid_value_usd 13568944.8388\n\nNature Portfolio (https://openalex.org/P4310319908): 806 · sum_apc_paid_value_usd 3234366.4396\nElsevier BV (https://openalex.org/P4310320990): 1270 · sum_apc_paid_value_usd 1627568.2292',
    );
    expect(notice).toBe(
      'Showing the first 2 of about 374 groups by sum_apc_paid_value_usd, descending; the rest each have sum_apc_paid_value_usd ≤ 1627568.2292. To see the rest, narrow `filters` or raise `per_page` (max 200).',
    );
  });

  it('measures authors with and without an ORCID', async () => {
    const h = { field: 'summary_stats.h_index', stat: 'median' };
    const { body, groups } = await analyze(
      { entity_type: 'authors', group_by: 'has_orcid', measures: [h] },
      {
        all: { median_summary_stats_h_index: 1 },
        meta: { count: 68489 },
        rows: [
          {
            key: 'false',
            key_display_name: 'not has ORCID',
            count: 54186,
            median_summary_stats_h_index: 1,
          },
          {
            key: 'true',
            key_display_name: 'has ORCID',
            count: 14303,
            median_summary_stats_h_index: 7.5,
          },
        ],
      },
    );
    expect(groups.map((g) => g.key_display_name)).toEqual(['false', 'true']);
    expect(body).toContain('\n\nfalse: 54186 · median_summary_stats_h_index 1\ntrue: 14303 · ');
  });
});

describe('values on both surfaces', () => {
  it('renders every level of a cross-tab, null and dates included, and names an alias as asked', async () => {
    const latest = { field: 'publication_date', stat: 'max' };
    const values = (fwci: number | null, oa: number, date: string) => ({
      median_fwci: fwci,
      percent_open_access_is_oa: oa,
      max_publication_date: date,
    });
    const { body, groups, summary } = await analyze(
      {
        group_by: 'publication_year,type',
        measures: [MEDIAN, { field: 'is_oa', stat: 'percent' }],
        rank_by: latest,
      },
      {
        all: values(1.1758, 100, '2023-12-29'),
        rows: [
          row('2023', 14872, values(1.1745, 100, '2023-12-29'), [
            row('erratum', 231, values(null, 99.5, '2023-12-29')),
            row('editorial', 5, values(null, 100, '2023-11-14')),
          ]),
        ],
      },
    );
    expect(groups[0]?.groups?.[0]).toEqual({
      key: 'erratum',
      key_display_name: 'erratum',
      count: 231,
      metric: { name: 'max_publication_date', value: '2023-12-29' },
      measures: { median_fwci: null, percent_is_oa: 99.5 },
    });
    expect(Object.keys(summary ?? {})).toEqual([
      'median_fwci',
      'percent_is_oa',
      'max_publication_date',
    ]);
    expect(bulletTree(body)).toEqual([
      {
        text: '2023: 14872 · max_publication_date 2023-12-29 · median_fwci 1.1745 · percent_is_oa 100',
        children: [
          {
            text: 'erratum: 231 · max_publication_date 2023-12-29 · median_fwci null · percent_is_oa 99.5',
            children: [],
          },
          {
            text: 'editorial: 5 · max_publication_date 2023-11-14 · median_fwci null · percent_is_oa 100',
            children: [],
          },
        ],
      },
    ]);
  });

  it('keeps a field name that holds a line break inside its line', async () => {
    const field = 'fwci\n# Injected';
    const values = { 'median_fwci\n# Injected': 2 };
    const { echo, groups, text } = await analyze(
      { measures: [{ field, stat: 'median' }], rank_by: { field, stat: 'median' }, per_page: 1 },
      {
        all: values,
        rows: [row('article', 9, values)],
        meta: { more_groups: true, groups_count: 2 },
      },
    );
    expect(groups[0]?.measures).toEqual({ 'median_fwci\n# Injected': 2 });
    expect(echo).not.toMatch(/[\r\n]/);
    expect(text).toContain('Injected');
    expect(text.split('\n').filter((line) => /^[\s>-]*#/.test(line))).toEqual([]);
  });

  it('leaves every new key out of a call with none of the new inputs', async () => {
    respond = () =>
      Response.json({ meta: { count: 5 }, group_by: [{ ...row('article', 5), median_fwci: 1 }] });
    const { structured } = await call({});
    expect(Object.keys(structured).sort()).toEqual(['echo', 'groups', 'meta', 'totalCount']);
    expect(structured.meta).toEqual({ count: 5, groups_count: 1, next_cursor: null });
    expect(structured.groups).toEqual([row('article', 5)]);
    expect(requests.map(({ url }) => url.pathname)).toEqual(['/works']);
  });
});

describe('notices', () => {
  const ranked = (values: (number | null)[], key = 'median_fwci') =>
    values.map((value, i) => row(`g${i}`, 10 - i, { [key]: value }));
  const all = { median_fwci: 1, percent_open_access_is_oa: 50, sum_fwci: 3 };
  const CUT =
    'This cross-tab is too large for OpenAlex to return whole, so a nested list of any length may be cut short. Narrow `filters` or group by fewer fields; a higher `min_count` can also make it fit.';

  it.each<[label: string, args: Json, answer: Answer, notice: string | undefined]>([
    [
      'a full page OpenAlex has nothing past',
      { min_count: 5, per_page: 2 },
      { rows: [row('a', 9), row('b', 7)] },
      undefined,
    ],
    [
      'a page in count order',
      { min_count: 5, per_page: 2 },
      { rows: [row('a', 9), row('b', 7)], meta: { more_groups: true, groups_count: 24 } },
      'Showing the first 2 of about 24 groups by count; the rest each have count ≤ 7. To see the rest, narrow `filters`, raise `per_page` (max 200), or walk every group with `order: "key"`.',
    ],
    [
      'a page OpenAlex says is not all, beside a total no larger than it',
      { min_count: 5, per_page: 2 },
      { rows: [row('a', 9), row('b', 7)], meta: { more_groups: true, groups_count: 2 } },
      'Showing the first 2 groups by count; more are left out, each with count ≤ 7. To see the rest, narrow `filters`, raise `per_page` (max 200), or walk every group with `order: "key"`.',
    ],
    [
      'a page OpenAlex gave no total for',
      { min_count: 5, per_page: 200 },
      { rows: [row('a', 9), row('b', 7)], meta: { more_groups: true, groups_count: null } },
      'Showing the first 2 groups by count; more are left out, each with count ≤ 7. To see the rest, narrow `filters` or walk every group with `order: "key"`.',
    ],
    [
      'a ranking whose last group has a value',
      { rank_by: MEDIAN, per_page: 2 },
      { all, rows: ranked([3, 1.5]), meta: { more_groups: true, groups_count: 4 } },
      'Showing the first 2 of about 4 groups by median_fwci, descending; the rest each have median_fwci ≤ 1.5, or no value. To see the rest, narrow `filters` or raise `per_page` (max 200).',
    ],
    [
      'a ranking whose last group has none',
      { rank_by: MEDIAN, per_page: 2 },
      { all, rows: ranked([3, null]), meta: { more_groups: true, groups_count: 4 } },
      'Showing the first 2 of about 4 groups by median_fwci, descending; the rest each have no median_fwci value. To see the rest, narrow `filters` or raise `per_page` (max 200).',
    ],
    [
      'a ranking by a percentage, which every group has',
      { rank_by: { field: 'is_oa', stat: 'percent' }, per_page: 2 },
      {
        all,
        rows: ranked([90, 40], 'percent_open_access_is_oa'),
        meta: { more_groups: true, groups_count: 4 },
      },
      'Showing the first 2 of about 4 groups by percent_is_oa, descending; the rest each have percent_is_oa ≤ 40. To see the rest, narrow `filters` or raise `per_page` (max 200).',
    ],
    [
      'a ranking with null groups after the values, which needs no warning',
      { rank_by: MEDIAN },
      { all, rows: ranked([3, null, null]) },
      undefined,
    ],
    [
      'a ranking no group has a value for',
      { rank_by: MEDIAN },
      { all: { median_fwci: null }, rows: ranked([null, null]) },
      'No group has a median_fwci value, so the groups are not ranked by it.',
    ],
    [
      'a tie',
      { rank_by: { field: 'fwci', stat: 'sum' }, min_count: 1 },
      { all, rows: ranked([0, 0], 'sum_fwci') },
      'Every group on this page has sum_fwci = 0, so they tie.',
    ],
    [
      'a true/false field, whose groups outnumber per_page',
      { group_by: 'is_oa', measures: [MEDIAN], per_page: 1 },
      { all, rows: ranked([3, 1]) },
      'per_page (1) does not apply to this group_by: OpenAlex returns all its groups on one page.',
    ],
    [
      'the same under a minimum size',
      { group_by: 'is_oa', min_count: 9, per_page: 1 },
      { rows: [row('true', 10), row('false', 9)] },
      'per_page (1) does not apply to this group_by: OpenAlex returns all its groups on one page, and those that reach min_count are here.',
    ],
    [
      'a cursor on a continent',
      {
        group_by: 'authorships.institutions.continent',
        min_count: 1,
        cursor: 'g1.IkFGIg',
      },
      { rows: [row('Q48', 10)] },
      '`cursor` was not applied: OpenAlex returns every group of this group_by on one page, in count order, so there is no further page.',
    ],
    [
      'a cross-tab with every group',
      { group_by: 'type,language', min_count: 1, per_page: 2 },
      { rows: [row('a', 9, {}, [row('en', 9), row('fr', 1)]), row('b', 7, {}, [])] },
      undefined,
    ],
    [
      'a cross-tab cut at both levels',
      { group_by: 'type,language', min_count: 1, per_page: 1 },
      {
        rows: [row('a', 9, {}, [row('en', 9), row('fr', 1)]), row('b', 7, {}, [row('en', 7)])],
      },
      'Showing the first 1 of 2 top-level groups by count; the 1 left out each have count ≤ 9. 1 nested list held more than per_page (1) groups and was cut to the first 1. To see the rest, narrow `filters` or raise `per_page` (max 200).',
    ],
    [
      'a cross-tab cut at the nested level alone, by key',
      { group_by: 'type,language', min_count: 1, order: 'key', per_page: 2 },
      {
        rows: ['a', 'b'].map((key) => row(key, 9, {}, [row('en', 9), row('fr', 2), row('it', 1)])),
      },
      '2 nested lists held more than per_page (2) groups and were cut to the first 2. To see the rest, narrow `filters` or raise `per_page` (max 200).',
    ],
    [
      'a cross-tab in key order that leaves groups out',
      { group_by: 'type,language', min_count: 1, order: 'key', per_page: 1 },
      { rows: [row('a', 1, {}, [row('en', 1)]), row('b', 7, {}, [row('en', 7)])] },
      'Showing the first 1 of 2 top-level groups in key order; the 1 left out each have a later key. To see the rest, narrow `filters` or raise `per_page` (max 200).',
    ],
    [
      'a cross-tab OpenAlex returned part of',
      { group_by: 'authorships.countries,publication_year', min_count: 1 },
      {
        rows: [row('US', 35274712, {}, [row('2023', 2)])],
        meta: { more_groups: true, groups_count: 241 },
      },
      `Showing the first 1 of about 241 top-level groups by count; the rest each have count ≤ 35274712. ${CUT}`,
    ],
    [
      'a cross-tab with every top-level group and nested lists that may be cut',
      { group_by: 'type,authorships.author.id', min_count: 1 },
      {
        rows: [row('a', 9, {}, [row('A1', 2)])],
        meta: { more_groups: true, groups_count: 1 },
      },
      CUT,
    ],
  ])('on %s', async (_label, args, answer, notice) => {
    const result = await analyze(args, answer);
    const own = result.notice
      ?.replace(/ ?OpenAlex builds authorships\.countries groups from only.*$/, '')
      .trim();
    expect(own || undefined).toBe(notice);
  });

  /** A plain key walk can wrap, and a short page is its end; this one does neither. */
  const WALK =
    'Send the same `measures` and `min_count` with every cursor. Only a null `next_cursor` ends the walk: under `min_count`, a page can be short or empty before the end.';
  const next = { next_cursor: 'g1.IkFGIg', more_groups: true };

  it.each<[label: string, args: Json, answer: Answer, notice: RegExp | string]>([
    [
      'a short page with more to come',
      { order: 'key' },
      { rows: [row('a', 9)], meta: next },
      `Showing 1 groups in key-ascending order. Pass the returned \`next_cursor\` to continue. ${WALK}`,
    ],
    [
      'an empty page with more to come',
      { cursor: 'g1.IkFBIg' },
      { rows: [], meta: next },
      `This page holds no groups, and the walk is not over: pass the returned \`next_cursor\` to continue. ${WALK}`,
    ],
    [
      'the last page',
      { cursor: 'g1.IkFBIg' },
      { rows: [row('a', 9)] },
      'Showing 1 groups in key-ascending order. This page ends the walk.',
    ],
    [
      'an empty page after the last',
      { cursor: 'g1.IkFBIg' },
      { rows: [] },
      /^The walk for .*min\\?_count=2.* is over: no group is left past this cursor\. Stop paging/,
    ],
    [
      'an empty first page',
      { order: 'key' },
      { rows: [] },
      /^No group reaches min_count \(2\) for .*\. Lower min_count; if there are still none, no matching entity has a value for the grouped field\.$/,
    ],
  ])('of a walk, on %s', async (_label, args, answer, notice) => {
    const result = await analyze({ min_count: 2, per_page: 50, ...args }, answer);
    if (typeof notice === 'string') expect(result.notice).toBe(notice);
    else expect(result.notice).toMatch(notice);
    expect(result.text).not.toContain('can wrap');
    expect(result.body.includes(WALK)).toBe(result.meta.next_cursor !== null);
  });

  it('says a walk with measures ends the same way in the text, without a minimum size', async () => {
    const { body } = await analyze(
      { measures: [MEDIAN], order: 'key' },
      { all, rows: ranked([1]), meta: next },
    );
    expect(body.endsWith(`Upstream next_cursor: \`g1.IkFGIg\`. ${WALK}`)).toBe(true);
  });

  it.each([
    [
      'a minimum size nothing reaches',
      { min_count: 500 },
      14872,
      'No group reaches min_count (500) for ',
    ],
    ['filters that match nothing', { min_count: 500 }, 0, 'No groups returned for '],
    ['no value for the grouped field', { measures: [MEDIAN] }, 9, 'No groups returned for '],
  ])('explains an empty page by %s', async (_label, args, count, opening) => {
    const { body, notice } = await analyze(args, { all, rows: [], meta: { count } });
    expect(notice?.startsWith(opening)).toBe(true);
    expect(body).toContain(
      'min_count' in args ? 'No groups of 500 or more entities found.' : 'No groups found.',
    );
  });

  it('gives way to the partial notice when OpenAlex stopped the query early', async () => {
    const { notice, text } = await analyze(
      { rank_by: MEDIAN, per_page: 2 },
      {
        all,
        rows: ranked([3, 1]),
        meta: { timed_out: true, more_groups: true, groups_count: 9 },
      },
    );
    expect(notice).toMatch(/^OpenAlex stopped this query after 5 seconds/);
    expect(notice).not.toContain('left out');
    expect(text).toContain('**Timed out:** true');
  });
});

/** What a plain ranking says when `measures` would answer, and when it would not. */
describe('a plain ranking with no value', () => {
  const plain = (rows: Row[]) => () => Response.json({ meta: { count: 9 }, group_by: rows });
  const NO_ADVICE =
    'No group has one: OpenAlex computes no mean, min, or max of some fields, and sums them as 0. Rank by another number field.';
  const TO_MEASURE = 'pass the same field and stat in `measures` too';

  it.each([
    ['a field measures computes', 'apc_paid.value_usd', {}, `Pass${TO_MEASURE.slice(4)}`],
    [
      'the same with include_unknown, which measures refuses',
      'apc_paid.value_usd',
      { include_unknown: true },
      `Drop include_unknown and ${TO_MEASURE}`,
    ],
    ['a field measures fails on', 'primary_location.source.summary_stats.h_index', {}, NO_ADVICE],
  ])('on %s', async (_label, field, args, expected) => {
    const key = `mean_${field.replaceAll('.', '_')}`;
    respond = plain([row('a', 5, { [key]: null }), row('b', 4, { [key]: null })]);
    const { structured } = await call({ rank_by: { field, stat: 'mean' }, ...args });
    expect(structured.notice).toContain(expected);
    expect(structured.notice?.includes(TO_MEASURE.slice(5))).toBe(expected !== NO_ADVICE);
  });

  /** OpenAlex refuses to split by each of these beside a statistic (`POST /query`, 2026-12-29). */
  it.each([
    ['works', 'mag_only', false],
    ['works', 'collection', false],
    ['works', 'cited_by_percentile_year.max', false],
    ['works', 'primary_location.version', false],
    ['publishers', 'hierarchy_level', false],
    ['sources', 'summary_stats.2yr_mean_citedness', false],
    ['authors', 'awards_count', false],
    ['funders', 'awards_count', true],
    ['authors', 'works_count', true],
  ])('sends %s grouped by %s to measures: %s', async (entity_type, group_by, advised) => {
    const key = 'mean_summary_stats_h_index';
    respond = plain([row('a', 5, { [key]: null }), row('b', 4, { [key]: null })]);
    const { structured } = await call({
      entity_type,
      group_by,
      rank_by: { field: 'summary_stats.h_index', stat: 'mean' },
    });
    expect(structured.notice?.includes(TO_MEASURE.slice(5))).toBe(advised);
  });

  it.each([
    ['authorships.institutions.continent', true],
    ['version', false],
    ['best_open_version', false],
  ])('sends a %s group_by to measures: %s', async (group_by, advised) => {
    respond = plain([row('a', 5), row('b', 4)]);
    const { structured } = await call({
      group_by,
      rank_by: { field: 'cited_by_count', stat: 'sum' },
    });
    expect(structured.notice).toContain('with no metric.');
    expect(structured.notice?.includes('in `measures` too to rank them by it.')).toBe(advised);
  });
});

describe('failures', () => {
  const error = (structured: unknown) =>
    (
      structured as {
        error: { data: { reason: string; recovery?: { hint: string } }; message: string };
      }
    ).error;

  it.each<[label: string, args: Json, reason: string]>([
    ['measures', { measures: [MEDIAN], include_unknown: true }, 'measures_with_include_unknown'],
    ['min_count', { min_count: 2, include_unknown: true }, 'measures_with_include_unknown'],
    [
      'a median ranking and a suffix on a nested field',
      { group_by: 'publication_year,type:include_unknown', rank_by: MEDIAN },
      'measures_with_include_unknown',
    ],
    [
      'measures of a venue h-index',
      { measures: [{ field: 'primary_location.source.summary_stats.h_index', stat: 'max' }] },
      'measure_not_computed',
    ],
    [
      'a mean ranking by it beside a minimum size',
      {
        min_count: 5,
        rank_by: {
          field: 'primary_location.source.summary_stats.2yr_mean_citedness',
          stat: 'mean',
        },
      },
      'measure_not_computed',
    ],
    ['rank_by and order', { rank_by: MEDIAN, order: 'count' }, 'rank_by_with_order'],
    ['rank_by and a cursor', { rank_by: MEDIAN, cursor: '*' }, 'rank_by_with_cursor'],
  ])('refuses %s before any request, on both surfaces', async (_label, args, reason) => {
    const { result, structured, text } = await call(args);
    expect(result.isError).toBe(true);
    const declared = analyzeTrendsTool.errors?.find((entry) => entry.reason === reason);
    expect(error(structured).data).toMatchObject({
      reason,
      recovery: { hint: declared?.recovery },
    });
    expect(text).toContain(reason);
    expect(requests).toEqual([]);
  });

  it.each([
    ['a plain ranking with include_unknown', { include_unknown: true }],
    ['a plain ranking by a venue h-index', {}],
  ])('still takes %s', async (_label, args) => {
    respond = () => Response.json({ meta: { count: 1 }, group_by: [] });
    const { result } = await call({
      rank_by: { field: 'primary_location.source.summary_stats.h_index', stat: 'mean' },
      ...args,
    });
    expect(result.isError).toBeFalsy();
  });

  it.each([
    [0, 'expected number to be >=1'],
    [2.5, 'Expected an integer'],
  ])('refuses min_count %s at the schema', async (min_count, message) => {
    const { result, text } = await call({ min_count });
    expect(result.isError).toBe(true);
    expect(text).toContain(message);
    expect(requests).toEqual([]);
  });

  const refused = (body: Json) => () => Response.json(body, { status: 400 });
  const report = (type: string, message: string, location: string) =>
    refused({ oqo: {}, validation: { valid: false, errors: [{ type, message, location }] } });

  it.each<[reason: string, args: Json, answer: () => Response, message: string]>([
    [
      'upstream_invalid_measure',
      { measures: [{ field: 'fwci', stat: 'percent' }] },
      report(
        'invalid_measure',
        "'percent' takes a yes/no column; 'fwci' isn't one.",
        'calculate[1].column_id',
      ),
      "'percent' takes a yes/no column; 'fwci' isn't one.",
    ],
    [
      'upstream_unmeasured_group_by',
      { group_by: 'version', min_count: 5 },
      refused({
        error: 'split_not_available',
        message: "Splitting by locations.version isn't available in calculations yet.",
      }),
      "Splitting by locations.version isn't available in calculations yet.",
    ],
    [
      'query_too_slow',
      { min_count: 5 },
      refused({
        error: 'query_too_slow',
        message:
          'This query ran past the 11-second limit while calculating the groups, so it was stopped.',
      }),
      'This query ran past the 11-second limit while calculating the groups, so it was stopped.',
    ],
    [
      'upstream_invalid_params_other',
      { min_count: 5, cursor: 'IkFGIg==' },
      refused({ error: 'invalid_cursor', message: "That cursor isn't one this query gave out." }),
      "That cursor isn't one this query gave out.",
    ],
    [
      'filter_not_translated',
      { min_count: 5, filters: { cited_by_count: '!0..10' } },
      report(
        'invalid_value_type',
        "Value '0-10' does not match the type 'number' of column 'cited_by_count'",
        'filter_rows[0].value',
      ),
      "Value '0-10' does not match the type 'number' of column 'cited_by_count'",
    ],
  ])('reports %s once, with its own recovery', async (reason, args, answer, message) => {
    respond = answer;
    const { result, structured } = await call(args);
    expect(result.isError).toBe(true);
    const declared = analyzeTrendsTool.errors?.find((entry) => entry.reason === reason);
    expect(declared).toBeDefined();
    expect(error(structured).message).toContain(message);
    expect(error(structured).data).toMatchObject({
      reason,
      recovery: { hint: declared?.recovery },
    });
    expect(requests).toHaveLength(1);
  });
});

describe('descriptions', () => {
  const { cursor, include_unknown, measures, min_count, order } = analyzeTrendsTool.input.shape;
  const nextCursor = analyzeTrendsTool.output.shape.meta.shape.next_cursor;

  it('says what a value means and what measuring changes', () => {
    expect(measures.description).toContain('A median is approximate.');
    expect(measures.description).toContain(
      "percent is of all the group's entities, so one with no value counts as false.",
    );
    expect(measures.description).toContain(
      'Measuring is_retracted or is_pulled brings pulled works into meta.count and the groups unless include_pulled is false.',
    );
  });

  /**
   * Of T10302's works by institution, the six leaders under `min` hold one work each; under `max`
   * they hold 13 to 1,021, since any size of group can hold the most-cited work (live, 2026-12-29).
   */
  it('names the statistics a one-entity group often leads', () => {
    expect(analyzeTrendsTool.input.shape.rank_by.description).toContain(
      'single-entity groups often lead a mean, median, percentage, or min',
    );
  });

  /** An author's works_count splits like any field; it is awards_count OpenAlex refuses. */
  it('names fields that measures refuse to group by, and the one that costs more', () => {
    const { group_by } = analyzeTrendsTool.input.shape;
    const refused = analyzeTrendsTool.errors?.find(
      ({ reason }) => reason === 'upstream_unmeasured_group_by',
    );
    for (const text of [group_by.description, refused?.when]) {
      expect(text).toContain("an author's awards_count");
      expect(text).toContain('mag_only');
      expect(text).not.toContain("an author's works_count");
    }
    expect(measures.description).toContain('except on a group_by of repository,');
  });

  it('says to carry measures and min_count with a cursor, and where such a walk ends', () => {
    expect(cursor.description).toContain('Send the same `measures` and `min_count` too');
    const end = 'such a walk ends only at a null next_cursor';
    for (const text of [analyzeTrendsTool.description, cursor.description, order.description]) {
      expect(text).toContain(end);
    }
    expect(nextCursor.description).toContain(end);
  });

  it('says which filter forms such a call does not take, and that it lists no merged ID', () => {
    const { filters } = analyzeTrendsTool.input.shape;
    expect(filters.description).toContain('takes slightly fewer forms, and fails rather than run');
    expect(filters.description).toContain('does not list it in meta.merged_ids');
  });

  it('says on each of the inputs that they exclude include_unknown', () => {
    expect(measures.description).toContain('Cannot be combined with include_unknown.');
    expect(min_count.description).toContain('Cannot be combined with include_unknown.');
    expect(include_unknown.description).toContain('Fails before any request beside measures');
  });
});
