/**
 * @fileoverview A blank optional input is unset: every optional input of every tool, sent as `""`
 * alone and with all the others, sends the requests and returns the answer the call without it
 * does. OPENALEX_BLANK_OPTIONAL_ENUM=false keeps each one refused. The real service runs against a
 * stubbed `fetch`, so a blank that reached OpenAlex would show in the request. (gh #199)
 * @module tests/mcp-server/tools/input-handling.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runToolContract } from '../../helpers/run-tool-contract.js';
import { queryOf, textOf } from '../../helpers/tool-result.js';

const mockConfig = vi.hoisted(() => ({
  apiKey: 'test-key',
  baseUrl: 'https://api.openalex.org',
  mailto: '',
  filterStringInput: true,
  clampPerPage: true,
  filterRecordRepair: true,
  selectStringInput: true,
  blankOptionalEnum: true,
}));
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => ({ ...mockConfig }) }));

const { initOpenAlexService } = await import('@/services/openalex/openalex-service.js');
const { analyzeTrendsTool } = await import('@/mcp-server/tools/definitions/analyze-trends.tool.js');
const { searchEntitiesTool } = await import(
  '@/mcp-server/tools/definitions/search-entities.tool.js'
);
const { resolveNameTool } = await import('@/mcp-server/tools/definitions/resolve-name.tool.js');
const { getCitationGraphTool } = await import(
  '@/mcp-server/tools/definitions/citation-graph.tool.js'
);
const { describeFieldsTool } = await import(
  '@/mcp-server/tools/definitions/describe-fields.tool.js'
);

type Args = Record<string, unknown>;

/** Each tool under the calls its optional inputs are blanked in. */
const CALLS = [
  { tool: searchEntitiesTool, args: { entity_type: 'works' } },
  { tool: searchEntitiesTool, args: { entity_type: 'works', query: 'kelp', search_mode: 'exact' } },
  { tool: searchEntitiesTool, args: { entity_type: 'works', id: 'W2741809807' } },
  { tool: analyzeTrendsTool, args: { entity_type: 'works', group_by: 'type' } },
  {
    tool: analyzeTrendsTool,
    args: {
      entity_type: 'works',
      group_by: 'type',
      rank_by: { field: 'cited_by_count', stat: 'sum' },
    },
  },
  {
    tool: analyzeTrendsTool,
    args: {
      entity_type: 'works',
      group_by: 'type',
      measures: [{ field: 'fwci', stat: 'median' }],
      min_count: 1,
    },
  },
  { tool: getCitationGraphTool, args: { seed_id: 'W2741809807', direction: 'citations' } },
  { tool: resolveNameTool, args: { query: 'kelp', entity_type: 'works' } },
  { tool: describeFieldsTool, args: { entity_type: 'works', context: 'filter' } },
] as const;

/** Optional inputs whose own schema accepts `""`, with the setting on or off. */
const TAKES_A_BLANK: Record<string, readonly string[]> = {
  openalex_search_entities: ['sort', 'seed'],
  openalex_get_citation_graph: ['sort'],
  openalex_describe_fields: ['query'],
};

/** The optional inputs a tool advertises: what a form client draws a field for and may leave blank. */
function optionalInputs(tool: (typeof CALLS)[number]['tool']): string[] {
  const { properties = {}, required = [] } = z.toJSONSchema(tool.input, { io: 'input' });
  return Object.keys(properties).filter((name) => !required.includes(name));
}

const omit = (args: Args, name: string): Args =>
  Object.fromEntries(Object.entries(args).filter(([key]) => key !== name));

const WORK = {
  id: 'https://openalex.org/W2741809807',
  display_name: 'The state of OA',
  cited_by_count: 1,
  referenced_works_count: 1,
  authorships: [1, 2, 3].map((n) => ({ author: { id: `https://openalex.org/A${n}` } })),
};

interface QueryBody {
  oqo?: { calculate?: { column_id?: string; measure: string }[] };
}

/** Answer a query object: as itself when it is only checked, and with groups when it is run. */
function answerQuery(url: URL, { oqo }: QueryBody): unknown {
  if (url.pathname === '/query') return { oqo: oqo ?? { get_rows: 'works' } };
  const keys = (oqo?.calculate ?? []).map(({ column_id, measure }) =>
    column_id ? `${measure}_${column_id}` : measure,
  );
  const row = { key: 'article', count: 1, ...Object.fromEntries(keys.map((key) => [key, 1])) };
  return {
    meta: { count: 1, groups_count: 1, more_groups: false, measures: keys.map((key) => ({ key })) },
    summary: { all: row },
    group_by: [{ ...row, key_display_name: 'article' }],
  };
}

/** Answer a request in the shape OpenAlex gives it: a record, an aggregation, matches, or a list. */
function answer(url: URL): unknown {
  if (/^\/works\/./.test(url.pathname)) return WORK;
  if (url.pathname.startsWith('/autocomplete')) {
    const match = { ...WORK, external_id: null, works_count: null, hint: null };
    return { meta: { count: 1 }, results: [{ ...match, entity_type: 'work' }] };
  }
  const meta = { count: 1, per_page: 25, next_cursor: null };
  if (!url.searchParams.has('group_by')) return { meta, results: [WORK] };
  const group = { key: 'article', key_display_name: 'article', count: 1, sum_cited_by_count: 1 };
  return { meta: { ...meta, groups_count: 1 }, results: [], group_by: [group] };
}

/** Run one call and return what it sent to OpenAlex beside what it returned. */
async function run(tool: (typeof CALLS)[number]['tool'], args: Args) {
  const requests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? String(init.body) : '';
      requests.push(`${url.pathname}?${queryOf(url)}${body}`);
      return Promise.resolve(
        Response.json(body ? answerQuery(url, JSON.parse(body) as QueryBody) : answer(url)),
      );
    }),
  );
  const result = await runToolContract(tool as typeof searchEntitiesTool, args as never);
  return { requests, isError: result.isError === true, result, text: textOf(result) };
}

/** What a caller can tell two calls apart by. */
async function outcome(tool: (typeof CALLS)[number]['tool'], args: Args) {
  const { requests, isError, result, text } = await run(tool, args);
  return { requests, isError, structured: result.structuredContent, text };
}

beforeEach(() => {
  mockConfig.blankOptionalEnum = true;
  initOpenAlexService();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a blank optional input (gh #199)', () => {
  const each = CALLS.flatMap(({ tool, args }) =>
    optionalInputs(tool).map((name) => ({ tool, args, name, label: JSON.stringify(args) })),
  );

  it('covers every optional input each tool advertises', () => {
    const covered = new Set(each.map(({ tool, name }) => `${tool.name}.${name}`));
    for (const known of [
      'openalex_search_entities.id',
      'openalex_search_entities.query',
      'openalex_search_entities.filters',
      'openalex_search_entities.select',
      'openalex_search_entities.cursor',
      'openalex_search_entities.slice',
      'openalex_analyze_trends.measures',
      'openalex_analyze_trends.min_count',
      'openalex_analyze_trends.rank_by',
      'openalex_analyze_trends.include_unknown',
      'openalex_get_citation_graph.per_page',
      'openalex_resolve_name.filters',
      'openalex_describe_fields.query',
    ]) {
      expect(covered).toContain(known);
    }
  });

  it.each(each)(
    '$tool.name reads $name: "" as the call without it, on $label',
    async ({ tool, args, name }) => {
      const without = await outcome(tool, omit(args, name));
      expect(without.isError).toBe(false);
      expect(await outcome(tool, { ...args, [name]: '' })).toEqual(without);
    },
  );

  it.each(CALLS)('$tool.name reads every other input blank at once, on $args', async (call) => {
    const { tool, args } = call;
    const blanks = Object.fromEntries(optionalInputs(tool).map((name) => [name, '']));
    const without = await outcome(tool, args);
    expect(without.isError).toBe(false);
    expect(await outcome(tool, { ...blanks, ...args })).toEqual(without);
  });

  it('runs the search a form client filled in, sending what the bare search sends', async () => {
    const blank = await run(searchEntitiesTool, {
      entity_type: 'works',
      query: 'kelp',
      id: '',
      cursor: '',
      select: '',
      filters: '',
    });
    const bare = await run(searchEntitiesTool, { entity_type: 'works', query: 'kelp' });
    expect(bare.requests).toHaveLength(1);
    expect(bare.requests[0]).toContain('search=kelp');
    expect(blank.requests).toEqual(bare.requests);
  });

  it.each([
    [searchEntitiesTool, { entity_type: 'works' }, ['search', 'filter', 'limit']],
    [analyzeTrendsTool, { entity_type: 'works', group_by: 'type' }, ['filter', 'limit']],
    [getCitationGraphTool, { seed_id: 'W2741809807', direction: 'citations' }, ['filter', 'limit']],
    [resolveNameTool, { query: 'kelp', entity_type: 'works' }, ['filter']],
  ] as const)('$name reads a blank under an alias as unset', async (tool, args, aliases) => {
    const without = await outcome(tool, args);
    for (const alias of aliases) {
      expect(await outcome(tool, { ...args, [alias]: '' }), alias).toEqual(without);
    }
    const all = Object.fromEntries(aliases.map((alias) => [alias, '']));
    expect(await outcome(tool, { ...args, ...all })).toEqual(without);
  });

  it('refuses text sent under an alias beside a blank canonical name, never dropping it', async () => {
    const { isError, requests, text } = await run(searchEntitiesTool, {
      entity_type: 'works',
      query: '',
      search: 'kelp',
    });
    expect(isError).toBe(true);
    expect(text).toContain('Unrecognized key: "search"');
    expect(requests).toEqual([]);
  });

  it('fails a semantic search whose query is blank as one with no query', async () => {
    const { requests, result, text } = await run(searchEntitiesTool, {
      entity_type: 'works',
      search_mode: 'semantic',
      query: '',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'semantic_without_query' } },
    });
    expect(text).toContain('semantic_without_query');
    expect(requests).toEqual([]);
  });
});

describe('a blank inside an object input (gh #199)', () => {
  const LOOKUP = { entity_type: 'works', id: 'W2741809807' };
  const GROUPS = { entity_type: 'works', group_by: 'type' };

  it.each<[label: string, slice: unknown, reads: Args | undefined]>([
    ['every part blank', { field: '', offset: '', limit: '' }, undefined],
    ['every part blank, as JSON text', '{"field":"","offset":"","limit":""}', undefined],
    ['a blank field beside an offset', { field: '', offset: 2, limit: '' }, undefined],
    ['no parts', {}, undefined],
    ['blank parts it does not have', { field: 'authorships', note: '', constructor: null }, {}],
    ['a blank offset and limit', { field: 'authorships', offset: '', limit: '' }, {}],
    ['a blank offset', { field: 'authorships', offset: '', limit: 2 }, { limit: 2 }],
    ['a blank limit, as JSON text', '{"field":"authorships","offset":1,"limit":""}', { offset: 1 }],
    [
      'a blank offset beside a number as text',
      { field: 'authorships', offset: '', limit: '2' },
      { limit: 2 },
    ],
  ])('reads slice with %s', async (_label, slice, reads) => {
    const expected =
      reads === undefined ? LOOKUP : { ...LOOKUP, slice: { field: 'authorships', ...reads } };
    const without = await outcome(searchEntitiesTool, expected);
    expect(without.isError).toBe(false);
    expect(await outcome(searchEntitiesTool, { ...LOOKUP, slice })).toEqual(without);
  });

  it('refuses a slice whose only part is misnamed, never answering without the window', async () => {
    const slice = { array: 'authorships' };
    const { isError, requests, result } = await run(searchEntitiesTool, { ...LOOKUP, slice });
    expect(isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(requests).toEqual([]);
  });

  it.each<[label: string, rank_by: unknown]>([
    ['both parts blank', { field: '', stat: '' }],
    ['both parts blank, as JSON text', '{"field":"","stat":""}'],
    ['both parts null', { field: null, stat: null }],
    ['a blank field and no stat', { field: '' }],
    ['no parts', {}],
    ['no parts, as JSON text', '{}'],
  ])('reads rank_by with %s as no ranking', async (_label, rank_by) => {
    const without = await outcome(analyzeTrendsTool, GROUPS);
    expect(without.requests[0]).not.toContain('sort=');
    expect(await outcome(analyzeTrendsTool, { ...GROUPS, rank_by })).toEqual(without);
    // With no ranking, `order` and `cursor` are free to be set.
    const byKey = { ...GROUPS, order: 'key' };
    expect(await outcome(analyzeTrendsTool, { ...byKey, rank_by })).toEqual(
      await outcome(analyzeTrendsTool, byKey),
    );
  });

  it.each<[label: string, rank_by: unknown]>([
    ['a blank stat', { field: 'cited_by_count', stat: '' }],
    ['no stat', { field: 'cited_by_count' }],
    ['a blank field', { field: '', stat: 'sum' }],
    ['a field of spaces', { field: '  ', stat: '' }],
    ['a blank stat, as JSON text', '{"field":"cited_by_count","stat":""}'],
    ['parts it does not have', { metric: 'cited_by_count', statistic: 'sum' }],
    ['its parts in capitals', { Field: 'cited_by_count', Stat: 'sum' }],
    ['an empty list', []],
  ])('refuses rank_by with %s', async (_label, rank_by) => {
    const { isError, requests, result } = await run(analyzeTrendsTool, { ...GROUPS, rank_by });
    expect(isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(requests).toEqual([]);
  });

  const MEDIAN = { field: 'fwci', stat: 'median' };

  it.each<[label: string, measures: unknown, reads: unknown[]]>([
    ['an empty list', [], []],
    ['one entry with both parts blank', [{ field: '', stat: '' }], []],
    ['one blank entry, as JSON text', '[{"field":"","stat":""}]', []],
    ['one object with both parts blank', { field: '', stat: '' }, []],
    ['a blank entry after a filled one', [MEDIAN, { field: '', stat: '' }], [MEDIAN]],
    ['one object in place of a list', MEDIAN, [MEDIAN]],
    ['a list as JSON text', '[{"field":"fwci","stat":"median"}]', [MEDIAN]],
    ['one object as JSON text', '{"field":"fwci","stat":"median"}', [MEDIAN]],
    ['the stat in capitals', [{ field: ' fwci ', stat: 'MEDIAN' }], [MEDIAN]],
  ])('reads measures with %s', async (_label, measures, reads) => {
    const plain = await outcome(analyzeTrendsTool, {
      ...GROUPS,
      ...(reads.length > 0 && { measures: reads }),
    });
    expect(plain.isError).toBe(false);
    expect(plain.requests).toHaveLength(reads.length > 0 ? 2 : 1);
    expect(await outcome(analyzeTrendsTool, { ...GROUPS, measures })).toEqual(plain);
  });

  it.each<[label: string, measures: unknown]>([
    ['a blank stat', [{ field: 'fwci', stat: '' }]],
    ['no field', [{ stat: 'median' }]],
    ['a stat OpenAlex has under another name', [{ field: 'fwci', stat: 'average' }]],
    ['a statistic as text', ['median fwci']],
  ])('refuses measures with %s', async (_label, measures) => {
    const { isError, requests } = await run(analyzeTrendsTool, { ...GROUPS, measures });
    expect(isError).toBe(true);
    expect(requests).toEqual([]);
  });

  /** The framework's own repairs still reach `rank_by`, alone and in a call holding blanks. */
  it.each<[label: string, args: Args]>([
    ['as JSON text', { rank_by: '{"field":"cited_by_count","stat":"sum"}' }],
    ['with the stat in capitals', { rank_by: { field: 'cited_by_count', stat: 'SUM' } }],
    [
      'beside blanks and a number as text',
      {
        rank_by: { field: 'cited_by_count', stat: 'SUM' },
        per_page: '200',
        filters: '',
        cursor: '',
        order: '',
      },
    ],
  ])('repairs rank_by sent %s', async (_label, args) => {
    const plain = await outcome(analyzeTrendsTool, {
      ...GROUPS,
      rank_by: { field: 'cited_by_count', stat: 'sum' },
    });
    expect(plain.requests[0]).toContain('sort=cited_by_count.sum%3Adesc');
    expect(await outcome(analyzeTrendsTool, { ...GROUPS, ...args })).toEqual(plain);
  });

  it('repairs a number, a boolean, a list, and JSON text in a call that also holds blanks', async () => {
    const plain = await outcome(searchEntitiesTool, {
      entity_type: 'works',
      filters: { type: 'article' },
      per_page: 15,
      include_pulled: true,
      select: ['doi'],
    });
    expect(plain.isError).toBe(false);
    const repaired = await outcome(searchEntitiesTool, {
      entity_type: 'works',
      filters: '{"type":"article"}',
      per_page: '15',
      include_pulled: 'true',
      select: 'doi',
      id: '',
      query: '',
      cursor: '',
      sample: '',
      slice: '',
    });
    expect(repaired).toEqual(plain);
  });

  it('still reads a native filter string in a call that also holds blanks', async () => {
    const { requests, isError } = await run(searchEntitiesTool, {
      entity_type: 'works',
      filters: 'type:article',
      id: '',
      cursor: '',
    });
    expect(isError).toBe(false);
    expect(requests[0]).toContain('filter=type%3Aarticle');
  });
});

describe('a blank that is still refused (gh #199)', () => {
  it.each<[label: string, tool: (typeof CALLS)[number]['tool'], args: Args]>([
    ['search entity_type', searchEntitiesTool, { entity_type: '' }],
    ['trends entity_type', analyzeTrendsTool, { entity_type: '', group_by: 'type' }],
    ['trends group_by', analyzeTrendsTool, { entity_type: 'works', group_by: '' }],
    ['graph seed_id', getCitationGraphTool, { seed_id: '', direction: 'citations' }],
    ['graph direction', getCitationGraphTool, { seed_id: 'W2741809807', direction: '' }],
    ['resolve query', resolveNameTool, { query: '' }],
    ['describe context', describeFieldsTool, { entity_type: 'works', context: '' }],
    ['filters of spaces', searchEntitiesTool, { entity_type: 'works', filters: '  ' }],
    [
      'trends filters of spaces',
      analyzeTrendsTool,
      { entity_type: 'works', group_by: 'type', filters: ' ' },
    ],
    ['select of spaces', searchEntitiesTool, { entity_type: 'works', select: '  ' }],
    ['a count of spaces', searchEntitiesTool, { entity_type: 'works', per_page: ' ' }],
  ])('%s', async (_label, tool, args) => {
    const { isError, requests } = await run(tool, args);
    expect(isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it('sends a blank filter value and a cursor of spaces on for OpenAlex to refuse', async () => {
    const blankValue = await run(searchEntitiesTool, {
      entity_type: 'works',
      filters: { type: '' },
    });
    expect(blankValue.requests[0]).toContain('filter=type%3A');
    const spaces = await run(searchEntitiesTool, { entity_type: 'works', cursor: ' ' });
    expect(spaces.requests[0]).toContain('cursor=+');
  });

  const refused = CALLS.flatMap(({ tool, args }) =>
    optionalInputs(tool)
      .filter((name) => !TAKES_A_BLANK[tool.name]?.includes(name))
      .map((name) => ({ tool, args, name, label: JSON.stringify(args) })),
  );

  it.each(refused)(
    '$tool.name refuses $name: "" with OPENALEX_BLANK_OPTIONAL_ENUM=false, on $label',
    async ({ tool, args, name }) => {
      mockConfig.blankOptionalEnum = false;
      const { isError, requests } = await run(tool, { ...args, [name]: '' });
      expect(isError).toBe(true);
      expect(requests).toEqual([]);
    },
  );

  it('refuses blank parts, and a blank native filter string by its own reason, with the setting off', async () => {
    mockConfig.blankOptionalEnum = false;
    for (const rank_by of [{ field: '', stat: '' }, {}, '{"field":"","stat":""}']) {
      const args = { entity_type: 'works', group_by: 'type', rank_by };
      expect((await run(analyzeTrendsTool, args)).isError, JSON.stringify(rank_by)).toBe(true);
    }
    const slice = { field: 'authorships', offset: '', limit: '' };
    expect(
      (await run(searchEntitiesTool, { entity_type: 'works', id: 'W2741809807', slice })).isError,
    ).toBe(true);
    const { result } = await run(searchEntitiesTool, { entity_type: 'works', filters: '' });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_filter_string' } },
    });
  });
});

describe('the schemas a blank is refused by (gh #199)', () => {
  const inputSchema = (tool: (typeof CALLS)[number]['tool']) =>
    z.toJSONSchema(tool.input, { io: 'input' }).properties ?? {};

  it('advertises rank_by as the object it takes', () => {
    expect(inputSchema(analyzeTrendsTool).rank_by).toStrictEqual({
      type: 'object',
      properties: {
        field: { type: 'string', minLength: 1, description: expect.any(String) },
        stat: {
          type: 'string',
          enum: ['mean', 'median', 'sum', 'min', 'max', 'percent'],
          description: expect.any(String),
        },
      },
      required: ['field', 'stat'],
      description: expect.stringMatching(/^Rank groups by a statistic/),
    });
  });

  it('advertises measures as a list of the same objects, and min_count as a whole number', () => {
    const { measures, min_count, rank_by } = inputSchema(analyzeTrendsTool) as Record<
      string,
      { items?: { properties: Record<string, object>; required: string[] } } & Args
    >;
    expect(measures).toMatchObject({ type: 'array', items: { type: 'object' } });
    expect(measures?.items?.required).toEqual(rank_by?.required);
    expect(measures?.items?.properties.stat).toMatchObject({
      enum: ['mean', 'median', 'sum', 'min', 'max', 'percent'],
    });
    expect(min_count).toEqual({
      type: 'integer',
      minimum: 1,
      description: expect.stringMatching(/^Leave out groups/),
    });
  });

  it.each([
    [searchEntitiesTool, 'id'],
    [searchEntitiesTool, 'query'],
    [searchEntitiesTool, 'cursor'],
    [analyzeTrendsTool, 'cursor'],
    [getCitationGraphTool, 'cursor'],
  ] as const)('$name advertises a non-empty %s, and does not offer a blank', (tool, name) => {
    expect(inputSchema(tool)[name]).toMatchObject({ type: 'string', minLength: 1 });
    expect((inputSchema(tool)[name] as { description: string }).description).not.toMatch(
      /empty string|blank/i,
    );
  });
});
