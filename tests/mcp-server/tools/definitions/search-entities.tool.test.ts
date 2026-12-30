/**
 * @fileoverview Tests for openalex_search_entities tool.
 * @module mcp-server/tools/definitions/search-entities.tool.test
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  invalidParams,
  JsonRpcErrorCode,
  notFound,
  rateLimited,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext as createCoreMockContext,
  getEnrichment,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clampPageSize } from '@/mcp-server/tools/page-size.js';
import { renderEntityRecord } from '@/mcp-server/tools/render-entity-record.js';
import type { EntityRecord, SearchParams, SearchResult } from '@/services/openalex/types.js';
import {
  answerFor,
  bareRorFilters,
  expectCountryGroupRecoveries,
  expectFilterPreflightFailure,
  expectUnknownCollectionFailure,
  FILTER_PREFLIGHT_CASES,
  STORED_WIKIDATA_LIST_NOTICE,
  UNKNOWN_COLLECTION,
  UNMATCHED_ROR_NOTICE,
  wikidataPages,
} from '../../../helpers/filter-preflight.js';
import {
  nodeTypes,
  nonAutolinks,
  renderedText as readMarkdown,
} from '../../../helpers/markdown.js';
import {
  authorship,
  authorships,
  contentTextBytes,
  defaultWork,
  slimAuthorship,
  utf8Bytes,
  workWithAuthorships,
} from '../../../helpers/openalex-records.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';
import { queryOf, quotedNotice, textOf } from '../../../helpers/tool-result.js';

const mockSearch = vi.fn<() => Promise<SearchResult>>();
const mockConfig = vi.hoisted(() => ({
  apiKey: '',
  baseUrl: 'https://api.openalex.org',
  mailto: '',
  filterStringInput: true,
  clampPerPage: true,
  filterRecordRepair: true,
  blankOptionalEnum: true,
}));
const conversionMetrics = vi.hoisted(() => ({ add: vi.fn() }));
const clampMetrics = vi.hoisted(() => ({ add: vi.fn() }));
const blankEnumMetrics = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string) =>
    name === 'openalex.count_input.clamps'
      ? clampMetrics
      : name === 'openalex.optional_enum.blanks'
        ? blankEnumMetrics
        : conversionMetrics,
}));

/**
 * Only the service accessor is faked. `normalizeId` stays real, so the id cases can check the
 * path segment the service will actually request rather than restating the tool's own input.
 */
vi.mock('@/services/openalex/openalex-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/openalex/openalex-service.js')>();
  return {
    ...actual,
    getOpenAlexService: () => ({ search: mockSearch }),
  };
});

/** A keyless server, for the one case that runs the real service (the budget 429). */
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ ...mockConfig }),
}));

const { BUDGET_EXHAUSTED_KEYLESS_HINT, SEMANTIC_UNAVAILABLE_HINT } = await import(
  '@/services/openalex/request-errors.js'
);
const { normalizeId } = await import('@/services/openalex/openalex-service.js');

const { searchEntitiesTool } = await import(
  '@/mcp-server/tools/definitions/search-entities.tool.js'
);

const createMockContext = (options?: Parameters<typeof createCoreMockContext>[0]) =>
  createCoreMockContext({ ...options, errors: searchEntitiesTool.errors });

describe('searchEntitiesTool', () => {
  it.each([
    ['openalex_search_entities', 100],
    ['openalex_get_citation_graph', 100],
    ['openalex_analyze_trends', 200],
  ] as const)('counts and logs every effective clamp for %s', (tool, maximum) => {
    const ctx = createMockContext();
    const log = vi.spyOn(ctx.log, 'info');
    expect(clampPageSize(1000, maximum, tool, ctx)).toEqual({
      applied: maximum,
      notice: `per_page 1000 exceeds the maximum of ${maximum}; using per_page ${maximum}.`,
    });
    expect(clampMetrics.add).toHaveBeenCalledExactlyOnceWith(1, {
      'mcp.tool.name': tool,
      'openalex.count_input.name': 'per_page',
      'openalex.count_input.maximum': maximum,
    });
    expect(log).toHaveBeenCalledExactlyOnceWith('Clamped per_page', {
      tool,
      requested: 1000,
      applied: maximum,
    });
    expect(clampPageSize(maximum, maximum, tool, ctx)).toEqual({
      applied: maximum,
      notice: undefined,
    });
    mockConfig.clampPerPage = false;
    expect(clampPageSize(1000, maximum, tool, ctx)).toEqual({ applied: 1000, notice: undefined });
    expect(clampMetrics.add).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('joins a clamp, filter conversion, and the list cap on a whole record past 64,000 bytes', async () => {
    const record = workWithAuthorships(1, 100, (n) => ({
      ...authorship(n),
      raw_affiliation_strings: ['Institute '.repeat(100)],
    }));
    mockSearch.mockResolvedValue({
      meta: { count: 1, per_page: 100, next_cursor: null },
      results: [record],
    });
    const result = await runToolContract(searchEntitiesTool, {
      entity_type: 'works',
      filters: 'type:article',
      select: ['authorships'],
      per_page: 150,
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { notice: string; results: EntityRecord[] };
    expect(structured.results).toEqual([record]);
    const { notice } = structured;
    expect(notice).toContain('using per_page 100');
    expect(notice).toContain('Converted native filter string');
    expect(notice).toContain('exactly 100');
    expect(notice).not.toContain('windowed');
    expect(
      result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    ).toContain(notice);
    expect(utf8Bytes(JSON.stringify(result.structuredContent))).toBeGreaterThan(64_000);
    expect(contentTextBytes(result.content)).toBeGreaterThan(64_000);
  });

  it('logs and counts one actual clamp with only bounded metric attributes', async () => {
    mockSearch.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const log = vi.spyOn(ctx.log, 'info');
    await searchEntitiesTool.handler(
      searchEntitiesTool.input.parse({ entity_type: 'works', per_page: 1_000_000 }),
      ctx,
    );
    expect(clampMetrics.add).toHaveBeenCalledExactlyOnceWith(1, {
      'mcp.tool.name': 'openalex_search_entities',
      'openalex.count_input.name': 'per_page',
      'openalex.count_input.maximum': 100,
    });
    expect(log).toHaveBeenCalledWith('Clamped per_page', {
      tool: 'openalex_search_entities',
      requested: 1_000_000,
      applied: 100,
    });
    expect(log.mock.calls.filter(([message]) => message === 'Clamped per_page')).toHaveLength(1);
  });

  it.each([
    { id: 'W1', search_mode: 'semantic' as const, per_page: 150 },
    { id: 'W1', sample: 25_000, per_page: 150 },
    { per_page: 100 },
  ])('does not disclose or count an unused clamp: %j', async (args) => {
    mockSearch.mockResolvedValue(sampleResult);
    const result = await runToolContract(searchEntitiesTool, { entity_type: 'works', ...args });
    expect(result.isError).toBeFalsy();
    expect(clampMetrics.add).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('using per_page');
  });

  it.each([60, 150])(
    'clamps a semantic per_page of %i to 50 with a notice on both surfaces',
    async (per_page) => {
      mockSearch.mockResolvedValue(sampleResult);
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'graph',
        search_mode: 'semantic',
        per_page,
      });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ perPage: 50 }),
        expect.anything(),
      );
      const notice = `per_page ${per_page} exceeds the semantic-search maximum of 50; using per_page 50.`;
      expect((result.structuredContent as { notice: string }).notice).toContain(notice);
      expect(JSON.stringify(result.content)).toContain(notice);
      expect(clampMetrics.add).toHaveBeenCalledExactlyOnceWith(1, {
        'mcp.tool.name': 'openalex_search_entities',
        'openalex.count_input.name': 'per_page',
        'openalex.count_input.maximum': 50,
      });
    },
  );

  it.each([51, 100])(
    'rejects a semantic per_page of %i under OPENALEX_CLAMP_PER_PAGE=false on both surfaces',
    async (per_page) => {
      mockConfig.clampPerPage = false;
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'graph',
        search_mode: 'semantic',
        per_page,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'semantic_per_page_cap',
            recovery: { hint: expect.stringContaining('50') },
          },
        },
      });
      expect(JSON.stringify(result.content)).toContain('semantic_per_page_cap');
      expect(mockSearch).not.toHaveBeenCalled();
      expect(clampMetrics.add).not.toHaveBeenCalled();
    },
  );

  it('leaves a semantic per_page of 50 unclamped', async () => {
    mockSearch.mockResolvedValue(sampleResult);
    const result = await runToolContract(searchEntitiesTool, {
      entity_type: 'works',
      query: 'graph',
      search_mode: 'semantic',
      per_page: 50,
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain('using per_page');
    expect(clampMetrics.add).not.toHaveBeenCalled();
  });
  it('clamps an oversized page and joins the empty-result notice on both surfaces', async () => {
    mockSearch.mockResolvedValue({
      meta: { count: 0, per_page: 100, next_cursor: null },
      results: [],
    });
    const result = await runToolContract(searchEntitiesTool, {
      entity_type: 'works',
      per_page: 150,
    });
    expect(result.isError).toBeFalsy();
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ perPage: 100 }),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining(
        'per_page 150 exceeds the maximum of 100; using per_page 100.',
      ),
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('per_page 150 exceeds the maximum of 100; using per_page 100.');
    expect(text).toContain('No matches');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.filterStringInput = true;
    mockConfig.clampPerPage = true;
    mockConfig.filterRecordRepair = true;
    mockConfig.blankOptionalEnum = true;
  });

  const sampleResult: SearchResult = {
    meta: { count: 2, per_page: 25, next_cursor: null },
    results: [
      { id: 'W001', display_name: 'Paper Alpha' },
      { id: 'W002', display_name: 'Paper Beta' },
    ],
  };

  it('searches with query and returns results', async () => {
    mockSearch.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = searchEntitiesTool.input.parse({
      entity_type: 'works',
      query: 'machine learning',
    });

    const result = await searchEntitiesTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'works',
        query: 'machine learning',
        searchMode: 'keyword',
        perPage: 25,
      }),
      ctx,
    );
    expect(result.results).toHaveLength(2);
    expect(result.meta.count).toBe(2);
  });

  it('retrieves a single entity by ID', async () => {
    const single: SearchResult = {
      meta: { count: 1, per_page: 1, next_cursor: null },
      results: [{ id: 'W001', display_name: 'Specific Paper' }],
    };
    mockSearch.mockResolvedValue(single);
    const ctx = createMockContext();
    const input = searchEntitiesTool.input.parse({
      entity_type: 'works',
      id: 'W001',
    });

    const result = await searchEntitiesTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: 'works', id: 'W001' }),
      ctx,
    );
    expect(result.results).toHaveLength(1);
  });

  /**
   * The tool hands `id` to the service verbatim; the service's `normalizeId` is what settles
   * the upstream path segment. Both halves are asserted so the chain a caller depends on —
   * the spelling they typed reaching OpenAlex in the one casing it answers — is pinned here.
   */
  it.each([
    ['an uppercase scheme', 'PMID:21491125', 'pmid:21491125'],
    ['a mixed-case scheme', 'Doi:10.1136/bmj.f5137', 'doi:10.1136/bmj.f5137'],
    ['a PubMed URL', 'https://pubmed.ncbi.nlm.nih.gov/21491125', 'pmid:21491125'],
  ])(
    'forwards %s to the service in a form that resolves upstream (gh #66)',
    async (_label, id, normalized) => {
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [{ id: 'W3147052403', display_name: 'The short QT syndrome' }],
      });
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({ entity_type: 'works', id });

      const result = await searchEntitiesTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'works', id }),
        ctx,
      );
      expect(normalizeId(id)).toBe(normalized);
      expect(result.results).toHaveLength(1);
    },
  );

  /**
   * `select` projects top-level fields, so a bibliometric leaf resolves as its parent object.
   * Both client surfaces must carry it — structuredContent and the rendered content[]. (gh #64)
   */
  it('carries an aliased summary_stats object on both output surfaces (gh #64)', async () => {
    const withStats: SearchResult = {
      meta: { count: 1, per_page: 25, next_cursor: null },
      results: [
        {
          id: 'A5022021627',
          display_name: 'Yann LeCun',
          summary_stats: { '2yr_mean_citedness': 13.98, h_index: 121, i10_index: 282 },
        },
      ],
    };
    mockSearch.mockResolvedValue(withStats);
    const ctx = createMockContext();
    const input = searchEntitiesTool.input.parse({
      entity_type: 'authors',
      query: 'Yann LeCun',
      select: ['id', 'display_name', 'h_index'],
    });

    const result = await searchEntitiesTool.handler(input, ctx);

    // The tool forwards the leaf name; the service is what widens it to the parent.
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ select: ['id', 'display_name', 'h_index'] }),
      ctx,
    );
    expect(result.results[0]).toMatchObject({
      summary_stats: { h_index: 121, i10_index: 282, '2yr_mean_citedness': 13.98 },
    });

    const blocks = searchEntitiesTool.format?.(result) ?? [];
    const text = blocks.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('121');
    expect(text).toContain('282');
    expect(text).toContain('13.98');
  });

  /**
   * The default works projection now carries `best_oa_location`, so the readable copy of a
   * paper is one call away. It is an upstream passthrough field, so both client surfaces
   * have to carry it — `structuredContent` and the rendered `content[]` alike. (gh #79)
   */
  it('carries best_oa_location on both output surfaces (gh #79)', async () => {
    const withBestOa: SearchResult = {
      meta: { count: 1, per_page: 25, next_cursor: null },
      results: [
        {
          id: 'W001',
          display_name: 'Paper Alpha',
          open_access: { is_oa: true, oa_status: 'green' },
          primary_location: { pdf_url: null },
          best_oa_location: {
            pdf_url: 'https://repo.example.org/alpha.pdf',
            license: 'cc-by',
            version: 'acceptedVersion',
          },
        },
      ],
    };
    mockSearch.mockResolvedValue(withBestOa);
    const ctx = createMockContext();
    const input = searchEntitiesTool.input.parse({ entity_type: 'works', query: 'alpha' });

    const parsed = searchEntitiesTool.output.parse(await searchEntitiesTool.handler(input, ctx));

    expect(parsed.results[0]).toMatchObject({
      best_oa_location: { pdf_url: 'https://repo.example.org/alpha.pdf' },
    });

    const blocks = searchEntitiesTool.format?.(withBestOa) ?? [];
    const text = blocks.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(text).toContain('**Best OA Location:**');
    expect(text).toContain('https://repo.example.org/alpha.pdf');
    expect(text).toContain('cc-by');
  });

  it('passes all optional params through on a cursor-paginated search', async () => {
    mockSearch.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = searchEntitiesTool.input.parse({
      entity_type: 'authors',
      query: 'smith',
      search_mode: 'exact',
      filters: { has_orcid: 'true' },
      sort: '-cited_by_count',
      select: ['id', 'display_name'],
      per_page: 10,
      cursor: 'abc123',
    });

    await searchEntitiesTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(
      {
        entityType: 'authors',
        query: 'smith',
        searchMode: 'exact',
        filters: { has_orcid: 'true' },
        sort: '-cited_by_count',
        select: ['id', 'display_name'],
        perPage: 10,
        cursor: 'abc123',
        page: undefined,
        id: undefined,
        sample: undefined,
        seed: undefined,
      },
      ctx,
    );
  });

  it('passes all optional params through on a page-paginated semantic search', async () => {
    mockSearch.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = searchEntitiesTool.input.parse({
      entity_type: 'authors',
      query: 'smith',
      search_mode: 'semantic',
      filters: { has_orcid: 'true' },
      sort: '-cited_by_count',
      select: ['id', 'display_name'],
      per_page: 10,
      page: 3,
    });

    await searchEntitiesTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(
      {
        entityType: 'authors',
        query: 'smith',
        searchMode: 'semantic',
        filters: { has_orcid: 'true' },
        sort: '-cited_by_count',
        select: ['id', 'display_name'],
        perPage: 10,
        cursor: undefined,
        page: 3,
        id: undefined,
        sample: undefined,
        seed: undefined,
      },
      ctx,
    );
  });

  it('applies the default search_mode and leaves per_page to the handler default', () => {
    const input = searchEntitiesTool.input.parse({
      entity_type: 'works',
      query: 'test',
    });
    // The handler defaults per_page — 25, or the sample size up to 100 (gh #124).
    expect(input.per_page).toBeUndefined();
    expect(input.search_mode).toBe('keyword');
  });

  it('rejects per_page > 50 with semantic search before calling upstream when clamping is off', async () => {
    mockConfig.clampPerPage = false;
    const ctx = createMockContext({ errors: searchEntitiesTool.errors });
    const input = searchEntitiesTool.input.parse({
      entity_type: 'works',
      query: 'climate',
      search_mode: 'semantic',
      per_page: 100,
    });

    await expect(searchEntitiesTool.handler(input, ctx)).rejects.toMatchObject({
      message: expect.stringMatching(/at most 50/i),
      data: expect.objectContaining({ reason: 'semantic_per_page_cap' }),
    });
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('reports sample_with_semantic for a semantic sample with no per_page when clamping is off', async () => {
    mockConfig.clampPerPage = false;
    const ctx = createMockContext({ errors: searchEntitiesTool.errors });
    const input = searchEntitiesTool.input.parse({
      entity_type: 'works',
      query: 'graph neural networks',
      search_mode: 'semantic',
      sample: 100,
    });

    await expect(searchEntitiesTool.handler(input, ctx)).rejects.toMatchObject({
      data: expect.objectContaining({ reason: 'sample_with_semantic' }),
    });
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('allows per_page ≤ 50 with semantic search', async () => {
    mockSearch.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = searchEntitiesTool.input.parse({
      entity_type: 'works',
      query: 'climate',
      search_mode: 'semantic',
      per_page: 50,
    });

    await searchEntitiesTool.handler(input, ctx);
    expect(mockSearch).toHaveBeenCalled();
  });

  describe('sample and seed (gh #14)', () => {
    it('passes sample and seed through to the service', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        sample: 5,
        seed: 'reproducible',
      });

      await searchEntitiesTool.handler(input, ctx);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ sample: 5, seed: 'reproducible' }),
        ctx,
      );
    });

    it('rejects sample + cursor with sample_with_cursor before calling upstream', async () => {
      const ctx = createMockContext({ errors: searchEntitiesTool.errors });
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        sample: 5,
        cursor: 'abc',
      });

      await expect(searchEntitiesTool.handler(input, ctx)).rejects.toMatchObject({
        message: expect.stringMatching(/sample.*cursor|one page only/i),
        data: expect.objectContaining({ reason: 'sample_with_cursor' }),
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('rejects seed without sample with seed_without_sample before calling upstream', async () => {
      const ctx = createMockContext({ errors: searchEntitiesTool.errors });
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        seed: 'abc',
      });

      await expect(searchEntitiesTool.handler(input, ctx)).rejects.toMatchObject({
        message: expect.stringMatching(/seed.*sample/i),
        data: expect.objectContaining({ reason: 'seed_without_sample' }),
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('accepts the largest sample OpenAlex draws, 10,000', () => {
      expect(searchEntitiesTool.input.parse({ entity_type: 'works', sample: 10_000 }).sample).toBe(
        10_000,
      );
    });

    it('rejects sample < 1 at the schema layer', () => {
      expect(() => searchEntitiesTool.input.parse({ entity_type: 'works', sample: 0 })).toThrow();
    });

    it('surfaces sample and seed in the enrichment echo', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        sample: 10,
        seed: 'xyz',
      });

      await searchEntitiesTool.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.echo).toContain('sample=10');
      expect(enrichment.echo).toContain('seed="xyz"');
    });
  });

  /**
   * OpenAlex draws up to 10,000 records per sample and pages a seeded draw with `page` and
   * `per_page`: pages are disjoint, their union is the draw, and a page past it comes back empty.
   * `meta.count` stays the population, so the draw is `min(sample, meta.count)`. Unseeded paging,
   * a sample over 10,000, and `page × per_page` over 10,000 are 400s upstream. (gh #124)
   */
  describe('paged samples (gh #124)', () => {
    const POPULATION = 65_411;
    const works = (from: number, n: number): EntityRecord[] =>
      Array.from({ length: n }, (_, i) => ({
        id: `https://openalex.org/W${from + i}`,
        display_name: `Work ${from + i}`,
      }));
    const pageOf = (records: EntityRecord[], count = POPULATION, per_page = 100): SearchResult => ({
      meta: { count, per_page, next_cursor: null },
      results: records,
    });
    /** `content[]` text through a CommonMark parse, as a client reads it. */
    const rendered = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      readMarkdown(result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
    const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.structuredContent as { notice?: string }).notice;
    /**
     * The notice as each surface carries it, as reader-visible text: code-span backticks dropped
     * from `structuredContent.notice`, as the CommonMark parse drops them from `content[]`.
     */
    const both = (result: Awaited<ReturnType<typeof runToolContract>>) => [
      (noticeOf(result) ?? '').replaceAll('`', ''),
      rendered(result),
    ];
    const seeded = { entity_type: 'works', sample: 300, seed: '7', per_page: 100 } as const;

    it.each([
      [undefined, 'page: 2'],
      [2, 'page: 3'],
    ] as const)(
      'points a seeded sample page %s with more of the draw at %s',
      async (page, pointer) => {
        mockSearch.mockResolvedValue(pageOf(works(((page ?? 1) - 1) * 100, 100)));
        const result = await runToolContract(searchEntitiesTool, {
          ...seeded,
          ...(page && { page }),
        });
        expect(result.isError).toBeFalsy();
        expect(mockSearch).toHaveBeenCalledWith(
          expect.objectContaining({ sample: 300, seed: '7', perPage: 100, page }),
          expect.anything(),
        );
        expect(noticeOf(result)).toContain(`continue with \`${pointer}\` and the same \`seed\``);
        for (const text of both(result)) {
          expect(text).toContain(`continue with ${pointer} and the same seed`);
          expect(text).toContain('300');
        }
      },
    );

    it('says the draw ends on its last page, with no pointer', async () => {
      mockSearch.mockResolvedValue(pageOf(works(200, 100)));
      const result = await runToolContract(searchEntitiesTool, { ...seeded, page: 3 });
      for (const text of both(result)) {
        expect(text).toContain('the draw ends on this page');
        expect(text).not.toMatch(/page: \d/);
      }
    });

    it('carries the exhausted advice alone on the empty page past the draw', async () => {
      mockSearch.mockResolvedValue(pageOf([]));
      const result = await runToolContract(searchEntitiesTool, { ...seeded, page: 4 });
      expect(result.isError).toBeFalsy();
      const notice = noticeOf(result) ?? '';
      expect(notice).toMatch(/^Pagination exhausted for /);
      for (const text of [notice, rendered(result)]) {
        expect(text).toContain('Pagination exhausted');
        expect(text).not.toContain('draw');
        expect(text).not.toMatch(/page: \d/);
      }
    });

    it.each([
      [4, 'page: 5'],
      [5, undefined],
    ] as const)(
      'ends a sample larger than its population at ceil(meta.count / per_page): page %i',
      async (page, pointer) => {
        mockSearch.mockResolvedValue(pageOf(works((page - 1) * 100, page === 5 ? 46 : 100), 446));
        const result = await runToolContract(searchEntitiesTool, {
          ...seeded,
          sample: 1000,
          page,
        });
        for (const text of both(result)) {
          expect(text).toContain('446');
          if (pointer) expect(text).toContain(`continue with ${pointer}`);
          else expect(text).toContain('the draw ends on this page');
        }
      },
    );

    it.each([
      ['a sample of 50 with no per_page', { sample: 50 }, 50],
      ['a sample of 100 with no per_page', { sample: 100, seed: '1' }, 100],
      ['a sample of 300 with no per_page', { sample: 300, seed: '1' }, 100],
      ['a search with no sample or per_page', {}, 25],
      ['a sample with an explicit per_page', { sample: 300, seed: '1', per_page: 25 }, 25],
    ] as const)('sizes the page for %s', async (_label, extra, perPage) => {
      mockSearch.mockResolvedValue(pageOf(works(0, Math.min(perPage, 50)), 50));
      const result = await runToolContract(searchEntitiesTool, { entity_type: 'works', ...extra });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ perPage }),
        expect.anything(),
      );
    });

    it('returns a whole small sample in one call with no notice', async () => {
      mockSearch.mockResolvedValue(pageOf(works(0, 50)));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 50,
      });
      expect((result.structuredContent as { results: unknown[] }).results).toHaveLength(50);
      expect(noticeOf(result)).toBeUndefined();
    });

    it('clamps an oversized per_page under a sample like a search, on both surfaces', async () => {
      mockSearch.mockResolvedValue(pageOf(works(0, 10), 10));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 10,
        per_page: 150,
      });
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ perPage: 100, sample: 10 }),
        expect.anything(),
      );
      const notice = 'per_page 150 exceeds the maximum of 100; using per_page 100.';
      expect(noticeOf(result)).toContain(notice);
      expect(rendered(result)).toContain(notice);
    });

    it('clamps a sample over 10,000 with a notice, logged and counted', async () => {
      mockSearch.mockResolvedValue(pageOf(works(0, 100)));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 25_000,
        seed: '1',
      });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ sample: 10_000, perPage: 100 }),
        expect.anything(),
      );
      const notice = 'sample 25000 exceeds the maximum of 10000; using sample 10000.';
      expect(noticeOf(result)).toContain(notice);
      expect(rendered(result)).toContain(notice);
      expect(clampMetrics.add).toHaveBeenCalledExactlyOnceWith(1, {
        'mcp.tool.name': 'openalex_search_entities',
        'openalex.count_input.name': 'sample',
        'openalex.count_input.maximum': 10_000,
      });
    });

    // Strict mode's schema rejection of `sample` 10,001 is pinned in tests/config/server-config.test.ts,
    // which loads the schema under each setting of OPENALEX_CLAMP_PER_PAGE.

    it('rejects page on an unseeded sample before the round trip, naming seed', async () => {
      mockSearch.mockResolvedValue(pageOf(works(0, 100)));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 300,
        per_page: 100,
        page: 2,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'sample_page_without_seed',
            recovery: { hint: expect.stringContaining('`seed`') },
          },
        },
      });
      const text = rendered(result);
      expect(text).toContain('sample_page_without_seed');
      expect(text).toContain('`seed`');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it.each([
      [101, 100],
      [201, 50],
      [334, 30],
    ])(
      'rejects page %i at per_page %i, past the first 10,000 records, before the round trip',
      async (page, per_page) => {
        mockSearch.mockResolvedValue(pageOf(works(0, 1)));
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          sample: 10_000,
          seed: '7',
          per_page,
          page,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'sample_page_too_deep',
              recovery: { hint: expect.stringContaining('25, 50, or 100') },
            },
          },
        });
        const text = rendered(result);
        expect(text).toContain('sample_page_too_deep');
        expect(text).toContain('25, 50, or 100');
        expect(text).toContain('10,000');
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it.each([
      [100, 100],
      [333, 30],
    ])('sends page %i at per_page %i, within the first 10,000 records', async (page, per_page) => {
      mockSearch.mockResolvedValue(pageOf(works(0, per_page), 65_411, per_page));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 10_000,
        seed: '7',
        per_page,
        page,
      });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ page, perPage: per_page }),
        expect.anything(),
      );
    });

    it.each([
      [332, 'continue with page: 333'],
      [333, 'Records 9,991–10,000 are reachable only at a per_page that divides 10,000'],
    ])(
      'points page %i at per_page 30 only at pages OpenAlex serves: %s',
      async (page, expected) => {
        mockSearch.mockResolvedValue(pageOf(works(0, 30), 65_411, 30));
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          sample: 10_000,
          seed: '7',
          per_page: 30,
          page,
        });
        for (const text of both(result)) {
          expect(text).toContain(expected);
          expect(text).not.toContain('page: 334');
        }
      },
    );

    it('measures depth against the clamped per_page', async () => {
      mockSearch.mockResolvedValue(pageOf(works(0, 1)));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 10_000,
        seed: '7',
        per_page: 500,
        page: 101,
      });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'sample_page_too_deep' } },
      });
    });

    it('returns page 1 of an unseeded multi-page sample with a notice naming seed', async () => {
      mockSearch.mockResolvedValue(pageOf(works(0, 100)));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 300,
      });
      expect(result.isError).toBeFalsy();
      for (const text of both(result)) {
        expect(text).toContain('Pass a seed to fix the draw and walk it with page');
        expect(text).toContain('300');
        expect(text).not.toMatch(/page: \d/);
      }
    });

    it('leaves an unseeded sample whose draw fits one page without a notice', async () => {
      mockSearch.mockResolvedValue(pageOf(works(0, 40), 40));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sample: 300,
      });
      expect(noticeOf(result)).toBeUndefined();
    });

    it('reports sample_with_semantic, not a page conflict, when a semantic sample pages', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'groundwater',
        search_mode: 'semantic',
        sample: 5,
        page: 2,
      });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'sample_with_semantic' } },
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('drops sample, seed, and page on an id lookup without clamping or rejecting them', async () => {
      mockSearch.mockResolvedValue(pageOf(works(1, 1), 1, 1));
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W1',
        sample: 25_000,
        page: 400,
      });
      expect(result.isError).toBeFalsy();
      expect(clampMetrics.add).not.toHaveBeenCalled();
      expect(noticeOf(result)).not.toContain('exceeds');
      expect(noticeOf(result)).toContain('sample');
    });

    it('declares the two page reasons as handler-local ValidationErrors and retires sample_with_page', () => {
      for (const reason of ['sample_page_without_seed', 'sample_page_too_deep']) {
        const entry = searchEntitiesTool.errors?.find((e) => e.reason === reason);
        expect(entry?.code, reason).toBe(JsonRpcErrorCode.ValidationError);
        expect(entry).not.toHaveProperty('thrownBy');
      }
      expect(searchEntitiesTool.errors?.map((e) => e.reason as string)).not.toContain(
        'sample_with_page',
      );
      const cursor = searchEntitiesTool.errors?.find((e) => e.reason === 'sample_with_cursor');
      expect(cursor?.recovery).not.toMatch(/single page/i);
    });

    it('documents sample paging on the sample, seed, page, and per_page descriptions', () => {
      const { sample, seed, page, per_page } = searchEntitiesTool.input.shape;
      expect(sample.description).toContain('10,000');
      expect(sample.description).not.toMatch(/single page only/i);
      expect(seed.description).toMatch(/page/);
      expect(page.description).toMatch(/sample/);
      expect(per_page.description).toMatch(/sample/);
    });
  });

  /**
   * OpenAlex ignores `sample` under `search.semantic` (the ranked page comes back under every
   * seed) and refuses any `sort` alongside `sample`. Both are settled locally, before the round
   * trip; an `id` lookup never applies either parameter and keeps passing them through with the
   * dropped-parameter notice. (gh #83, #85)
   */
  describe('sample conflicts (gh #83, #85)', () => {
    /** The `content[]` text a client reads, through a CommonMark parse. */
    const renderedText = (blocks: { type: string; text?: string }[] | undefined) =>
      readMarkdown(
        (blocks ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n'),
      );

    const single: SearchResult = {
      meta: { count: 1, per_page: 1, next_cursor: null },
      results: [{ id: 'W2741809807', display_name: 'The state of OA' }],
    };

    it.each([
      ['sample alone', { sample: 5 }],
      ['sample with seed', { sample: 5, seed: '1' }],
      ['a sample above the semantic per-page cap', { sample: 60 }],
      ['the largest sample', { sample: 100, seed: 'x' }],
    ] as const)(
      'rejects %s under semantic mode on both surfaces with no upstream call',
      async (_label, extra) => {
        // A resolved value makes `not.toHaveBeenCalled()` load-bearing: a forwarded call would
        // succeed rather than fail for some other reason.
        mockSearch.mockResolvedValue(sampleResult);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          query: 'groundwater recharge',
          search_mode: 'semantic',
          select: ['id'],
          ...extra,
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'sample_with_semantic',
              recovery: { hint: expect.stringMatching(/keyword or exact/i) },
            },
          },
        });
        const rendered = renderedText(result.content);
        expect(rendered).toContain('sample_with_semantic');
        expect(rendered).toMatch(/keyword or exact/i);
        expect(rendered).toMatch(/page/);
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        'a keyword query sorted by citations',
        { query: 'groundwater recharge', sort: 'cited_by_count' },
      ],
      ['a relevance sort', { query: 'groundwater recharge', sort: '-relevance_score' }],
      [
        'a filter-only listing sorted by date',
        { filters: { publication_year: '2023' }, sort: 'publication_date' },
      ],
      [
        'an exact query with a multi-key sort',
        { query: 'aquifer', search_mode: 'exact', sort: '-publication_year,cited_by_count' },
      ],
      ['a seeded sample', { query: 'groundwater recharge', seed: '1', sort: '-cited_by_count' }],
    ] as const)(
      'rejects sample with sort — %s — on both surfaces with no upstream call',
      async (_label, extra) => {
        mockSearch.mockResolvedValue(sampleResult);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          sample: 5,
          select: ['id'],
          ...extra,
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'sample_with_sort',
              recovery: { hint: expect.stringMatching(/remove `sort` or remove `sample`/i) },
            },
          },
        });
        const rendered = renderedText(result.content);
        expect(rendered).toContain('sample_with_sort');
        expect(rendered).toMatch(/remove `sort` or remove `sample`/i);
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['sample and semantic mode', { sample: 5, search_mode: 'semantic', query: 'groundwater' }],
      ['sample and sort', { sample: 5, sort: 'cited_by_count' }],
      [
        'sample, semantic mode, and sort',
        { sample: 60, search_mode: 'semantic', query: 'x', sort: '-cited_by_count', seed: '1' },
      ],
    ] as const)(
      'still resolves an id lookup carrying %s, naming them in the notice',
      async (_label, extra) => {
        mockSearch.mockResolvedValue(single);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W2741809807',
          ...extra,
        });

        expect(result.isError).toBeFalsy();
        expect(mockSearch).toHaveBeenCalledTimes(1);
        const notice = (result.structuredContent as { notice?: string }).notice ?? '';
        expect(notice).toMatch(/not applied/i);
        const rendered = renderedText(result.content);
        for (const name of Object.keys(extra).filter((key) => key !== 'query')) {
          expect(notice, `${name} missing from the notice`).toContain(name);
          expect(rendered, `${name} missing from content[]`).toContain(name);
        }
        expect(rendered).toContain('W2741809807');
      },
    );

    it.each([
      ['keyword', 'keyword'],
      ['exact', 'exact'],
    ] as const)('forwards a %s-mode sample with no sort to the service', async (_l, searchMode) => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'groundwater recharge',
        search_mode: searchMode,
        sample: 5,
        seed: '1',
      });

      await searchEntitiesTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ searchMode, sample: 5, seed: '1', sort: undefined }),
        ctx,
      );
    });

    it('forwards a sort with no sample to the service', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'groundwater recharge',
        sort: 'cited_by_count',
      });

      await searchEntitiesTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ sort: 'cited_by_count', sample: undefined }),
        ctx,
      );
    });

    it.each(['', '  '])(
      'treats the blank sort %j from a form client as no sort, which the service never sends',
      async (sort) => {
        mockSearch.mockResolvedValue(sampleResult);
        const ctx = createMockContext();
        const input = searchEntitiesTool.input.parse({ entity_type: 'works', sample: 5, sort });

        await expect(searchEntitiesTool.handler(input, ctx)).resolves.toBeDefined();
        expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ sample: 5 }), ctx);
      },
    );

    it('declares both reasons as handler-local ValidationErrors', () => {
      for (const reason of ['sample_with_semantic', 'sample_with_sort']) {
        const entry = searchEntitiesTool.errors?.find((e) => e.reason === reason);
        expect(entry, `${reason} missing from the contract`).toBeDefined();
        expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
        // Unmarked, so `error-contract-unthrown` keeps checking the handler throws them.
        expect(entry).not.toHaveProperty('thrownBy');
      }
    });

    it('documents the conflicts on the sample and sort descriptions', () => {
      const sample = searchEntitiesTool.input.shape.sample.description ?? '';
      const sort = searchEntitiesTool.input.shape.sort.description ?? '';
      expect(sample).toMatch(/semantic/i);
      expect(sample).toMatch(/sort/);
      expect(sort).toMatch(/sample/);
    });
  });

  describe('enrichment', () => {
    it('populates echo and totalCount on success', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'climate',
        filters: { is_oa: 'true' },
        sort: '-cited_by_count',
        search_mode: 'semantic',
      });

      await searchEntitiesTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(2);
      expect(enrichment.echo).toContain('entity_type=works');
      expect(enrichment.echo).toContain('query="climate"');
      expect(enrichment.echo).toContain('filters={"is_oa":"true"}');
      expect(enrichment.echo).toContain('sort="-cited_by_count"');
      expect(enrichment.echo).toContain('search_mode=semantic');
      // Semantic responses always disclose that `meta.count` is a candidate count.
      expect(enrichment.notice).toMatch(/candidate set rather than every match/i);
    });

    it('carries the budget reading the service writes through to structuredContent', () => {
      // The service populates `budget` from the OpenAlex rate-limit headers via ctx.enrich.
      // structuredContent is built as output.extend(enrichment), which silently strips any
      // field the tool did not declare — the declaration is what makes it reach a client.
      const budget = { costUsd: 0.001, remainingUsd: 0.0689, resetsInSeconds: 5554 };
      const structured = searchEntitiesTool.output
        .extend(searchEntitiesTool.enrichment!)
        .parse({ ...sampleResult, echo: 'entity_type=works', totalCount: 2, budget });

      expect(structured.budget).toEqual(budget);
      expect(searchEntitiesTool.enrichmentTrailer?.budget?.render?.(budget)).toContain(
        '$0.0689 left today',
      );
    });

    /**
     * The echo used to advertise two constraints while only one reached upstream. Both are
     * forwarded to the service now, so the echo and the query agree. (gh #70)
     */
    it.each([
      ['alias first', { year: '2020', publication_year: '2024' }],
      ['canonical first', { publication_year: '2024', year: '2020' }],
    ])('echoes both colliding filter constraints and forwards both — %s', async (_l, filters) => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({ entity_type: 'works', filters });

      await searchEntitiesTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ filters }), ctx);
      const { echo } = getEnrichment(ctx);
      expect(echo).toContain('"year":"2020"');
      expect(echo).toContain('"publication_year":"2024"');
    });

    it('omits search_mode from echo when keyword (default)', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({ entity_type: 'works', query: 'x' });
      await searchEntitiesTool.handler(input, ctx);
      expect(getEnrichment(ctx).echo).not.toContain('search_mode');
    });

    it('sets notice when results are empty', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'xyzzy_no_match',
      });

      await searchEntitiesTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(0);
      expect(enrichment.notice).toMatch(/No matches/i);
      expect(enrichment.notice).toContain('xyzzy_no_match');
    });

    it('does not set notice when results are present', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({ entity_type: 'works', query: 'ml' });

      await searchEntitiesTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });
  });

  describe('id precedence (gh #55)', () => {
    const single: SearchResult = {
      meta: { count: 1, per_page: 1, next_cursor: null },
      results: [{ id: 'W2741809807', display_name: 'The state of OA' }],
    };

    /** Every param `search()`'s `id` branch drops, passed together. */
    const idWithSearchParams = {
      entity_type: 'works',
      id: 'W2741809807',
      query: 'quantum computing',
      search_mode: 'semantic',
      filters: { publication_year: '1900' },
      sort: '-cited_by_count',
      sample: 5,
      seed: 'abc',
    };

    it('echoes only entity_type and id, never the dropped search params', async () => {
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse(idWithSearchParams);

      await searchEntitiesTool.handler(input, ctx);

      const { echo } = getEnrichment(ctx);
      expect(echo).toBe('entity_type=works | id="W2741809807"');
      for (const dropped of ['query', 'filters', 'sort', 'sample', 'seed', 'search_mode']) {
        expect(echo, `echo still advertises ${dropped}`).not.toContain(dropped);
      }
    });

    it('notices every dropped param by name, sample and seed included', async () => {
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse(idWithSearchParams);

      await searchEntitiesTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      for (const dropped of ['query', 'search_mode', 'filters', 'sort', 'sample', 'seed']) {
        expect(notice, `${dropped} is dropped but unnamed in the notice`).toContain(dropped);
      }
      expect(notice).toMatch(/not applied/i);
    });

    it('stays silent when an id lookup carries no search params', async () => {
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({ entity_type: 'works', id: 'W2741809807' });

      await searchEntitiesTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('does not notice pagination params, which carry no caller intent here', async () => {
      // `per_page` always arrives with its schema default, so a caller's intent cannot be
      // told apart from its absence — naming it would be noise on every id lookup.
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        id: 'W2741809807',
        per_page: 50,
        cursor: 'abc',
      });

      await searchEntitiesTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('still accepts the combination rather than rejecting it', async () => {
      // Rejecting id + filters would break callers passing a harmless leftover today.
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        id: 'W2741809807',
        filters: { is_oa: 'true' },
      });

      const result = await searchEntitiesTool.handler(input, ctx);
      expect(result.results).toHaveLength(1);
    });

    it('leaves the echo untouched on a search with no id', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'climate',
        filters: { is_oa: 'true' },
        sort: '-cited_by_count',
      });

      await searchEntitiesTool.handler(input, ctx);

      const { echo } = getEnrichment(ctx);
      expect(echo).toContain('query="climate"');
      expect(echo).toContain('filters={"is_oa":"true"}');
      expect(echo).toContain('sort="-cited_by_count"');
    });
  });

  describe('search-only validations skipped on an id lookup (gh #61)', () => {
    const single: SearchResult = {
      meta: { count: 1, per_page: 1, next_cursor: null },
      results: [{ id: 'W2741809807', display_name: 'The state of OA' }],
    };

    it('accepts a semantic per_page over the cap, which the lookup never paginates', async () => {
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext({ errors: searchEntitiesTool.errors });
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        id: 'W2741809807',
        search_mode: 'semantic',
        per_page: 100,
      });

      const result = await searchEntitiesTool.handler(input, ctx);

      expect(result.results).toHaveLength(1);
      expect(mockSearch).toHaveBeenCalled();
      expect(getEnrichment(ctx).notice).toContain('search_mode');
    });

    it('accepts sample alongside cursor, neither of which reaches the lookup', async () => {
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext({ errors: searchEntitiesTool.errors });
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        id: 'W2741809807',
        sample: 5,
        cursor: '*',
      });

      const result = await searchEntitiesTool.handler(input, ctx);

      expect(result.results).toHaveLength(1);
      expect(mockSearch).toHaveBeenCalled();
      expect(getEnrichment(ctx).notice).toContain('sample');
    });

    it('accepts seed without sample, which the lookup never seeds', async () => {
      mockSearch.mockResolvedValue(single);
      const ctx = createMockContext({ errors: searchEntitiesTool.errors });
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        id: 'W2741809807',
        seed: 'abc',
      });

      const result = await searchEntitiesTool.handler(input, ctx);

      expect(result.results).toHaveLength(1);
      expect(mockSearch).toHaveBeenCalled();
      expect(getEnrichment(ctx).notice).toContain('seed');
    });

    it('applies the search inputs beside a blank id, which names no record (gh #199)', async () => {
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: '',
        seed: 'abc',
      });
      // `seed` without `sample` is refused on a search and ignored on a lookup.
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'seed_without_sample' } },
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });
  });

  /**
   * A form client sends `""` for every field left empty, so a blank reaches the service as an
   * input never sent, and the echo names only what ran. (gh #199)
   */
  describe('blank inputs', () => {
    it.each([
      ['cursor', { cursor: '' }],
      ['query', { query: '' }],
      ['id', { id: '' }],
      ['filters', { filters: '' }],
      ['select', { select: '' }],
    ])('reads a blank %s as unset through the deployed argument handling', async (name, blank) => {
      mockSearch.mockResolvedValue(sampleResult);
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        ...blank,
      } as never);
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledTimes(1);
      const [sent] = mockSearch.mock.lastCall as unknown as [Record<string, unknown>];
      expect(sent[name]).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ echo: 'entity_type=works' });
    });

    it('rejects semantic search with no query, which never ran a semantic search', async () => {
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        search_mode: 'semantic',
        per_page: 1,
        select: ['id'],
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          data: expect.objectContaining({
            reason: 'semantic_without_query',
            recovery: { hint: expect.stringMatching(/query/i) },
          }),
        },
      });
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('declares semantic_without_query as a ValidationError on the contract', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'semantic_without_query');
      expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
    });

    it.each([
      ['exact', 'exact'],
      ['keyword', 'keyword'],
    ])('leaves %s mode free to run without a query', async (_label, searchMode) => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext({ errors: searchEntitiesTool.errors });
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        search_mode: searchMode,
        filters: { is_oa: 'true' },
      });

      await expect(searchEntitiesTool.handler(input, ctx)).resolves.toBeDefined();
    });

    it('keeps filter-only and bare listing queries working', async () => {
      // Omitting `query` and `id` is a supported discovery path, not the bug.
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext({ errors: searchEntitiesTool.errors });
      const input = searchEntitiesTool.input.parse({ entity_type: 'works' });

      const result = await searchEntitiesTool.handler(input, ctx);

      expect(result.results).toHaveLength(2);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: undefined, id: undefined }),
        ctx,
      );
    });
  });

  describe('upstream 400 recovery (gh #43)', () => {
    it('carries the sort-requires-search reason and recovery from the service', async () => {
      mockSearch.mockRejectedValue(
        invalidParams('Must include a search query in order to sort by relevance_score.', {
          reason: 'upstream_sort_requires_search',
        }),
      );

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        sort: '-relevance_score',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'upstream_sort_requires_search',
            recovery: { hint: expect.stringMatching(/active search/i) },
          },
        },
      });
    });

    it('carries the neutral other-400 reason and recovery from the service', async () => {
      mockSearch.mockRejectedValue(
        invalidParams('Invalid cursor value provided.', {
          reason: 'upstream_invalid_params_other',
        }),
      );

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'climate',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'upstream_invalid_params_other',
            recovery: { hint: expect.stringMatching(/upstream message/i) },
          },
        },
      });
    });

    it('points an invalid-ID-value 400 at openalex_resolve_name (gh #49)', async () => {
      mockSearch.mockRejectedValue(
        invalidParams("'Albert' is not a valid OpenAlex ID.", {
          reason: 'upstream_invalid_id_value',
        }),
      );

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { 'authorships.author.id': 'Albert Einstein' },
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'upstream_invalid_id_value',
            recovery: { hint: expect.stringMatching(/openalex_resolve_name/) },
          },
        },
      });
    });

    /**
     * The 400 family is thrown through the `invalidParams` factory, so a contract entry
     * declaring `ValidationError` advertises a code the caller never receives.
     */
    it('declares InvalidParams for every reason the 400 family delivers (gh #53)', () => {
      const upstream400Reasons = [
        'comma_in_filter_value',
        'upstream_invalid_params',
        'upstream_invalid_id_value',
        'upstream_sort_requires_search',
        'upstream_invalid_params_other',
      ];
      for (const reason of upstream400Reasons) {
        const entry = searchEntitiesTool.errors?.find((e) => e.reason === reason);
        expect(entry, `${reason} missing from the contract`).toBeDefined();
        expect(entry?.code, `${reason} declares the wrong code`).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
      }
    });
  });

  /**
   * A wildcard OpenAlex refuses reaches the caller under its own reason with this tool's
   * recovery, through the real service against a verbatim upstream body (2026-11-10). The
   * classification table lives in the service suite; these cases prove the wiring. (gh #134)
   */
  describe('wildcard 400s through the real service (gh #134)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const REQUIRES_EXACT =
      'Wildcards (* or ?) require exact (no-stem) search. The default search is stemmed, so the literal text before the wildcard is removed when the work is indexed and the search returns wrong results. Use the search.exact= parameter instead (or the default.search.exact filter), e.g. search.exact=karst AND microplastic*.';
    const PREFIX_TOO_SHORT =
      'A * wildcard needs at least 3 leading characters: "A*". Add characters before the *, e.g. abc*.';

    it.each([
      ['upstream_wildcard_requires_exact', 'karst AND microplastic*', REQUIRES_EXACT],
      ['upstream_wildcard_prefix_too_short', 'A*', PREFIX_TOO_SHORT],
    ])('%s carries its declared recovery on both surfaces', async (reason, query, message) => {
      const declared = searchEntitiesTool.errors?.find((e) => e.reason === reason);
      expect(declared, `${reason} missing from the contract`).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        thrownBy: 'service',
      });
      const fetchMock = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: 'Invalid query parameters error.', message }), {
            status: 400,
          }),
        ),
      );
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );

      const result = await runToolContract(searchEntitiesTool, { entity_type: 'works', query });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message,
          data: { reason, upstreamMessage: message, recovery: { hint: declared?.recovery } },
        },
      });
      const text = readMarkdown(
        (result.content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      );
      expect(text).toContain(message);
      expect(text).toContain(`Recovery: ${declared?.recovery}`);
      expect(text).toContain(reason);
    });
  });

  describe('429 budget exhaustion (gh #54)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /** Run a search whose service call fails on the budget; return the wire hint and text. */
    async function budgetFailure(): Promise<{ hint: unknown; text: string }> {
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'climate',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'upstream_budget_exhausted', retryable: false },
        },
      });
      const { error } = result.structuredContent as {
        error: { data: { recovery?: { hint?: unknown } } };
      };
      const text = (result.content ?? [])
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      return { hint: error.data.recovery?.hint, text };
    }

    /**
     * A keyed server's throw carries no hint of its own, so the contract's recovery reaches the
     * caller — and it must not tell a caller to set a key the server already sends. (gh #90)
     */
    it('keyed: fills a key-neutral recovery from the contract', async () => {
      mockSearch.mockRejectedValue(
        rateLimited('Insufficient budget. Resets at 21:31 UTC.', {
          reason: 'upstream_budget_exhausted',
          retryable: false,
          retryAfter: 39436,
        }),
      );
      const { hint, text } = await budgetFailure();
      expect(hint).toContain("the error's retryAfter is the seconds until then");
      expect(text).toContain('retry after 39436 s');
      expect(hint).not.toMatch(/OPENALEX_API_KEY|openalex\.org\/settings/);
      expect(text).toContain(`Recovery: ${String(hint)}`);
    });

    /**
     * The free-key advice is written by the service on a keyless server, so the search runs on the
     * real service (keyless via the config mock) against a stubbed budget 429 — the case fails if
     * the service stops attaching the hint.
     */
    it('keyless: carries the service hint with the free-key advice on both surfaces (gh #90)', async () => {
      const fetchMock = vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              message:
                'Insufficient budget. This request costs $0.001 but you only have $0 remaining. Resets at 21:31 UTC.',
            }),
            {
              status: 429,
              statusText: 'Too Many Requests',
              headers: { 'Retry-After': '39436' },
            },
          ),
        ),
      );
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );

      const { hint, text } = await budgetFailure();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(hint).toBe(BUDGET_EXHAUSTED_KEYLESS_HINT);
      expect(hint).toContain("the error's retryAfter is the seconds until then");
      expect(text).toContain('retry after 39436 s');
      expect(hint).toContain('OPENALEX_API_KEY');
      expect(hint).toContain('https://openalex.org/settings/api');
      expect(text).toContain(`Recovery: ${BUDGET_EXHAUSTED_KEYLESS_HINT}`);
    });

    it('declares the budget entry non-retryable and the throttle entry retryable', () => {
      const budget = searchEntitiesTool.errors?.find(
        (e) => e.reason === 'upstream_budget_exhausted',
      );
      const throttle = searchEntitiesTool.errors?.find((e) => e.reason === 'rate_limited');
      expect(budget?.retryable).toBe(false);
      expect(throttle?.retryable).toBe(true);
    });
  });

  /**
   * A semantic search whose query embedding failed upstream reaches the caller as an outage with
   * the retry-or-keyword hint, through the real service against a stubbed OpenAlex error body —
   * never as a caller error naming the embedding service's host. The classification table lives
   * in the service suite; these cases prove the wiring to both client surfaces. (gh #96)
   */
  describe('semantic embedding failures (gh #96)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    async function failWith(
      status: number,
      error: string,
      message: string,
      searchMode: 'keyword' | 'semantic',
    ) {
      vi.useFakeTimers();
      const fetchMock = vi.fn((input: unknown) =>
        new URL(String(input)).hostname === 'api.openalex.org'
          ? Promise.resolve(new Response(JSON.stringify({ error, message }), { status }))
          : Promise.reject(new Error(`unmocked fetch: ${String(input)}`)),
      );
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );

      const pending = runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'graph neural networks for molecules',
        search_mode: searchMode,
      });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.isError).toBe(true);
      const { error: envelope } = result.structuredContent as {
        error: {
          code: number;
          message: string;
          data: Record<string, unknown> & { recovery?: { hint?: string } };
        };
      };
      const text = (result.content ?? [])
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      return { envelope, text, attempts: fetchMock.mock.calls.length };
    }

    it.each([
      [
        'an embedding-service 429',
        'Failed to embed query: 429 Client Error: Too Many Requests for url: https://embed.example.com/ai-gateway/mlflow/v1/embeddings',
      ],
      [
        'an embedding-service connection failure',
        "Failed to embed query: HTTPSConnectionPool(host='embed.example.com', port=443): Max retries exceeded with url: /ai-gateway/mlflow/v1/embeddings (Caused by NewConnectionError('…'))",
      ],
    ])('reports %s as upstream_unavailable with the semantic hint', async (_label, message) => {
      const { envelope, text, attempts } = await failWith(
        400,
        'Invalid query parameters error.',
        message,
        'semantic',
      );

      expect(envelope).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_unavailable',
          recovery: { hint: SEMANTIC_UNAVAILABLE_HINT },
          upstreamMessage: message,
        },
      });
      // The raw body stays on the server; `upstreamMessage` is what the client receives of it.
      expect(envelope.data).not.toHaveProperty('body');
      expect(envelope.data).not.toHaveProperty('responseBody');
      expect(envelope.message).not.toContain('embed.example.com');
      expect(text).not.toContain('embed.example.com');
      expect(text).toContain(`Recovery: ${SEMANTIC_UNAVAILABLE_HINT}`);
      expect(text).toContain('(reason upstream_unavailable');
      expect(attempts).toBe(3);
    });

    it('adds the semantic hint to a semantic search that OpenAlex answers 503', async () => {
      const { envelope, text } = await failWith(
        503,
        'Semantic search is busy',
        'Semantic search is busy (the query embedding timed out). Please retry in a minute.',
        'semantic',
      );

      expect(envelope).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable', recovery: { hint: SEMANTIC_UNAVAILABLE_HINT } },
      });
      expect(text).toContain(`Recovery: ${SEMANTIC_UNAVAILABLE_HINT}`);
    });

    it('keeps the contract recovery on a keyword search that OpenAlex answers 503', async () => {
      const { envelope, text, attempts } = await failWith(
        503,
        'Service Unavailable',
        'Service Unavailable',
        'keyword',
      );
      const recovery = searchEntitiesTool.errors?.find(
        (e) => e.reason === 'upstream_unavailable',
      )?.recovery;
      if (!recovery) throw new Error('upstream_unavailable declares no recovery');

      expect(envelope).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable', recovery: { hint: recovery } },
      });
      expect(text).toContain(`Recovery: ${recovery}`);
      expect(text).not.toContain(SEMANTIC_UNAVAILABLE_HINT);
      expect(attempts).toBe(3);
    });

    it('says which id lookups OpenAlex bills in the costUsd description', () => {
      const costUsd =
        searchEntitiesTool.enrichment?.budget?.unwrap().shape.costUsd.description ?? '';
      expect(costUsd).not.toMatch(/^USD this call spent\. 0 for an `id` lookup —/);
      expect(costUsd).toMatch(/ISSN, keyword slug, or arXiv ID whose 10\.48550 DOI OpenAlex holds/);
      expect(costUsd).toMatch(
        /arXiv ID no work carries the 10\.48550 DOI of, found by its landing page/,
      );
      expect(costUsd).toContain('W2741809807#x');
    });

    it('names the failed semantic embedding where upstream_unavailable applies', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'upstream_unavailable');
      expect(entry?.when).toContain('Failed to embed query:');
      expect(entry?.when).toMatch(/semantic/);
    });
  });

  /**
   * Identifier and URL fields skip provider-text normalization and come back byte-identical to
   * upstream, so the `results` description cannot call every text value decoded. (gh #94)
   */
  it('describes identifier and URL fields as returned exactly as OpenAlex stores them', () => {
    expect(searchEntitiesTool.output.shape.results.description ?? '').toMatch(
      /identifier and URL fields[^.]*exactly as OpenAlex stores them/,
    );
  });

  describe('untitled records (gh #51)', () => {
    const untitledPage: SearchResult = {
      meta: { count: 2, per_page: 25, next_cursor: null },
      results: [
        { id: 'W4235673932', display_name: null },
        { id: 'W2741809807', display_name: 'A Titled Paper' },
      ],
    };

    it('accepts a null display_name through output validation, keeping the whole page', async () => {
      mockSearch.mockResolvedValue(untitledPage);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        filters: { openalex: 'W4235673932|W2741809807' },
      });

      const parsed = searchEntitiesTool.output.parse(await searchEntitiesTool.handler(input, ctx));

      expect(parsed.results).toHaveLength(2);
      expect(parsed.results[0]).toMatchObject({ id: 'W4235673932', display_name: null });
      expect(parsed.results[1]).toMatchObject({ display_name: 'A Titled Paper' });
    });

    it('renders an untitled record under its ID', () => {
      const blocks = searchEntitiesTool.format?.(untitledPage) ?? [];
      const output = (blocks[0] as { type: 'text'; text: string }).text;
      expect(output).toContain('### W4235673932');
      expect(output).toContain('### A Titled Paper');
    });
  });

  describe('multi-key sort (gh #52)', () => {
    it('forwards a comma-separated sort to the service verbatim', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        sort: '-publication_year,cited_by_count',
      });

      await searchEntitiesTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ sort: '-publication_year,cited_by_count' }),
        ctx,
      );
    });

    it('documents per-key descending prefixes on the sort parameter', () => {
      const description = searchEntitiesTool.input.shape.sort.description ?? '';
      expect(description).toMatch(/comma-separate/i);
      expect(description).toContain('-publication_year,cited_by_count');
    });
  });

  /**
   * OpenAlex indexes PMCIDs, so the tool forwards one like any other identifier, and a PMCID
   * OpenAlex does not hold is an ordinary miss: the contract's generic not-found recovery reaches
   * both client surfaces. The miss runs the real service against a stubbed 404, so the case fails
   * if the service writes a recovery of its own for the scheme.
   */
  describe('PMCID lookups (gh #67)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const pmcIds: [label: string, id: string][] = [
      ['a bare PMCID', 'PMC3084216'],
      ['a PMC URL', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/'],
      ['a legacy PMC URL', 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216/'],
    ];

    it.each(pmcIds)('forwards %s to the service as pmcid:PMC…', async (_label, id) => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({ entity_type: 'works', id });

      await searchEntitiesTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'works', id }),
        ctx,
      );
      expect(normalizeId(id)).toBe('pmcid:PMC3084216');
    });

    it.each(pmcIds)(
      'carries the generic not-found recovery on both client surfaces for %s',
      async (_label, id) => {
        const fetchMock = vi.fn((input: unknown) =>
          new URL(String(input)).pathname === '/works/pmcid:PMC3084216'
            ? Promise.resolve(
                new Response('<!doctype html><title>404 Not Found</title>', { status: 404 }),
              )
            : Promise.reject(new Error(`unmocked fetch: ${String(input)}`)),
        );
        vi.stubGlobal('fetch', fetchMock);
        const actual = await vi.importActual<
          typeof import('@/services/openalex/openalex-service.js')
        >('@/services/openalex/openalex-service.js');
        actual.initOpenAlexService();
        const service = actual.getOpenAlexService();
        mockSearch.mockImplementation((...args: unknown[]) =>
          service.search(...(args as [SearchParams, Context])),
        );
        const recovery = searchEntitiesTool.errors?.find(
          (entry) => entry.reason === 'entity_not_found',
        )?.recovery;

        const result = await runToolContract(searchEntitiesTool, { entity_type: 'works', id });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.NotFound,
            data: {
              reason: 'entity_not_found',
              path: '/works/pmcid:PMC3084216',
              recovery: { hint: recovery },
            },
          },
        });
        const rendered = readMarkdown(
          (result.content ?? [])
            .map((block) => (block.type === 'text' ? block.text : ''))
            .join('\n'),
        );
        expect(rendered).toContain(`Recovery: ${recovery}`);
        expect(rendered).not.toMatch(/indexes no PMCIDs/i);
      },
    );

    it('lists PMCID among the id forms that resolve', () => {
      const description = searchEntitiesTool.input.shape.id.description ?? '';
      expect(description).toContain(
        'PMCID ("PMC1234567" or a PubMed Central URL such as "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/")',
      );
      expect(description).not.toMatch(/indexes no PMCIDs|resolves nothing/i);
    });
  });

  it('documents the keyword slug and URL forms on the id parameter (gh #68)', () => {
    const description = searchEntitiesTool.input.shape.id.description ?? '';
    expect(description).toMatch(/keywords?/i);
    expect(description).toContain('https://openalex.org/keywords/groundwater');
  });

  /**
   * These run the real service against a routed `fetch`, so the URL parse, the type check, and
   * the funder-DOI lookup are the ones that ship; only `api.openalex.org` paths a case lists
   * answer. (gh #98, #99)
   */
  describe('id lookups through the real service (gh #98, #99)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /** A listed path OpenAlex answers with its HTML 404 page. */
    const NO_SUCH_RECORD = Symbol('404');

    /** Route `mockSearch` to the real service; `fetch` answers only the listed paths. */
    async function useRealService(routes: Record<string, unknown>) {
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        const body = url.hostname === 'api.openalex.org' ? routes[url.pathname] : undefined;
        if (body === NO_SUCH_RECORD) {
          const page = '<!doctype html><title>404 Not Found</title>';
          return Promise.resolve(new Response(page, { status: 404 }));
        }
        return body === undefined
          ? Promise.reject(new Error(`unmocked fetch: ${url.pathname}`))
          : Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      });
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
      return fetchMock;
    }

    const contentText = (result: { content?: { type: string; text?: string }[] }) =>
      (result.content ?? []).map((block) => block.text ?? '').join('\n');

    it('fetches a record-page URL as the bare ID on both surfaces', async () => {
      const fetchMock = await useRealService({
        '/works/W2741809807': { id: 'https://openalex.org/W2741809807', display_name: 'A Work' },
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'https://openalex.org/works/W2741809807',
      });

      expect(result.isError).toBeFalsy();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        results: [{ id: 'https://openalex.org/W2741809807', display_name: 'A Work' }],
      });
      expect(contentText(result)).toContain('A Work');
    });

    it.each([
      ['authors', 'W2741809807', 'work', 'works'],
      ['works', 'https://openalex.org/authors/A5023888391', 'author', 'authors'],
    ])(
      'fails entity_type %s with %s as id_type_mismatch before any request',
      async (entityType, id, noun, ownType) => {
        const fetchMock = await useRealService({});

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: entityType as 'works',
          id,
        });

        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'id_type_mismatch',
              recovery: { hint: expect.stringContaining('letter') },
            },
          },
        });
        const text = contentText(result);
        expect(text).toContain(`${noun} ID`);
        expect(text).toContain(`entity_type "${ownType}"`);
        expect(text).toContain('id_type_mismatch');
      },
    );

    it('fails a concept ID under topics as id_type_mismatch, steering to topics by name', async () => {
      const fetchMock = await useRealService({});

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'topics',
        id: 'C71924100',
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'id_type_mismatch' } },
      });
      const text = contentText(result);
      expect(text).toContain('concept ID');
      expect(text).toContain('openalex_resolve_name');
    });

    /** The recovery's letter table names every routable letter, awards' `G` included. (gh #125) */
    it.each([
      ['works', 'G417894356', 'award', 'awards'],
      ['awards', 'W2741809807', 'work', 'works'],
    ])(
      'fails entity_type %s with %s as id_type_mismatch, its recovery naming G awards',
      async (entityType, id, noun, ownType) => {
        const fetchMock = await useRealService({});

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: entityType as 'works',
          id,
        });

        expect(fetchMock).not.toHaveBeenCalled();
        const error = (
          result.structuredContent as {
            error: { data: { reason: string; recovery: { hint: string } } };
          }
        ).error;
        expect(error.data.reason).toBe('id_type_mismatch');
        expect(error.data.recovery.hint).toContain('F funders, G awards');
        const text = contentText(result);
        expect(text).toContain(`${noun} ID`);
        expect(text).toContain(`entity_type "${ownType}"`);
        expect(text).toContain('G awards');
      },
    );

    it('lists every entity type and ID letter, awards included, in the descriptions (gh #125)', () => {
      expect(searchEntitiesTool.description).toContain('publishers, funders, awards)');
      expect(searchEntitiesTool.input.shape.id.description).toContain('F funders, G awards;');
    });

    it('declares id_type_mismatch as a service-thrown ValidationError', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'id_type_mismatch');
      expect(entry).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        thrownBy: 'service',
      });
    });

    it('documents the URL spellings an id accepts', () => {
      const description = searchEntitiesTool.input.shape.id.description ?? '';
      expect(description).toContain('https://openalex.org/works/W2741809807');
      expect(description).toMatch(/api\.openalex\.org/);
    });

    const nsfFunder = {
      id: 'https://openalex.org/F4320306076',
      display_name: 'National Science Foundation',
    };

    it.each(['10.13039/100000001', 'doi:10.13039/100000001', 'https://doi.org/10.13039/100000001'])(
      'returns the funder a Funder Registry DOI %s names, on both surfaces (gh #98, #176)',
      async (id) => {
        const fetchMock = await useRealService({
          '/funders/doi:10.13039/100000001': nsfFunder,
        });

        const result = await runToolContract(searchEntitiesTool, { entity_type: 'funders', id });

        expect(result.isError).toBeFalsy();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.structuredContent).toMatchObject({ results: [nsfFunder] });
        expect(contentText(result)).toContain('National Science Foundation');
      },
    );

    it('fails a DOI no funder carries as entity_not_found (gh #98, #176)', async () => {
      const fetchMock = await useRealService({
        '/funders/doi:10.1038/nature12373': NO_SUCH_RECORD,
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'funders',
        id: '10.1038/nature12373',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'entity_not_found' } },
      });
      const text = contentText(result);
      expect(text).toContain('/funders/doi:10.1038/nature12373');
      expect(text).toContain('(reason entity_not_found');
    });

    it.each(['../authors/A5023888391', '../works?search=graphene'])(
      'fails id %j as id_dot_segment before any request, on both surfaces (gh #109)',
      async (id) => {
        const fetchMock = await useRealService({});

        const result = await runToolContract(searchEntitiesTool, { entity_type: 'works', id });

        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'id_dot_segment',
              recovery: { hint: expect.stringContaining('relative path segments') },
            },
          },
        });
        expect(contentText(result)).toContain('id_dot_segment');
        expect(contentText(result)).toContain('relative path segments');
      },
    );

    it('fetches a DOI ending in # as the record it names, on both surfaces (gh #109)', async () => {
      const fetchMock = await useRealService({
        '/works/doi:10.1002/(sici)1097-461x(1997)64:6%3C735::aid-qua10%3E3.0.co;2-%23': {
          id: 'https://openalex.org/W1538625961',
          display_name: 'The quantum theory of radiation',
        },
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: '10.1002/(sici)1097-461x(1997)64:6<735::aid-qua10>3.0.co;2-#',
      });

      expect(result.isError).toBeFalsy();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        results: [{ id: 'https://openalex.org/W1538625961' }],
      });
      expect(contentText(result)).toContain('The quantum theory of radiation');
    });

    it('declares id_dot_segment as a service-thrown ValidationError (gh #109)', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'id_dot_segment');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it('names the two billed exceptions to free id lookups, a funder DOI not among them (gh #176)', () => {
      const costUsd =
        searchEntitiesTool.enrichment?.budget.unwrap().shape.costUsd.description ?? '';
      const [, billed = ''] = costUsd.split('OpenAlex bills like one list request');
      expect(billed).toContain('characters past the identifier itself');
      expect(billed).toContain('arXiv ID no work carries the 10.48550 DOI of');
      expect(costUsd).not.toMatch(/funder/i);
      expect(searchEntitiesTool.input.shape.id.description ?? '').toMatch(/10\.13039/);
    });
  });

  /**
   * The filter path is shared by every filter-taking tool; this proves the tool reaches it with
   * the caller's filters and that the request carries what the service built, as sent. The
   * value table itself lives in the service suite.
   */
  describe('filters on the wire through the real service (gh #107, #101)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const contentText = (result: { content?: { type: string; text?: string }[] }) =>
      (result.content ?? []).map((block) => block.text ?? '').join('\n');

    async function run(
      filters: Record<string, unknown> | string,
      entityType: 'works' | 'awards' | 'funders' = 'works',
      upstream: object = { meta: { count: 0, per_page: 25 }, results: [] },
    ) {
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        return url.hostname === 'api.openalex.org' && url.pathname === `/${entityType}`
          ? Promise.resolve(answerFor(url, upstream))
          : Promise.reject(new Error(`unmocked fetch: ${url.href}`));
      });
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: entityType,
        filters,
      });
      const sentFilter = () =>
        new URL(String(fetchMock.mock.calls.at(-1)?.[0])).search
          .slice(1)
          .split('&')
          .find((pair) => pair.startsWith('filter='));
      return { fetchMock, result, sentFilter };
    }

    it('sends a "+" AND as a raw "+"', async () => {
      const { result, sentFilter } = await run({
        'authorships.institutions.country_code': 'DE+US',
      });
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe('filter=authorships.institutions.country_code%3ADE+US');
    });

    it.each([
      ['title.search', '"graph neural" networks'],
      ['title.search.exact', '"graph neural" networks'],
      ['type', '"article"'],
      ['geo.city', '!"New York"'],
    ])('preserves balanced quotation for %s', async (key, value) => {
      const { result, fetchMock } = await run({ [key]: value });
      expect(result.isError).toBeFalsy();
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
        `${key}:${value}`,
      );
    });

    /**
     * The value table lives in the service suite; these prove both input forms reach it. (gh #172)
     */
    it.each([
      ['a record', { doi: 'http://doi.org/10.1038/a|10.1038/b' }],
      ['a native string', 'doi:http://doi.org/10.1038/a|10.1038/b'],
    ])('rewrites an identifier URL in %s', async (_label, filters) => {
      const { result, fetchMock } = await run(filters);
      expect(result.isError).toBeFalsy();
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
        'doi:https://doi.org/10.1038/a|10.1038/b',
      );
    });

    it('converts a native filter string before the service', async () => {
      const { result, fetchMock } = await run('issn:0920-8542');
      expect(result.isError).toBeFalsy();
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
        'issn:0920-8542',
      );
    });

    it.each([
      ['title.search', 'graph "neural'],
      ['abstract.search.exact', 'graph "neural'],
      ['type', 'ar"ticle'],
    ])('rejects unmatched quotation in %s before a request', async (key, value) => {
      const { result, fetchMock } = await run({ [key]: value });
      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'unmatched_quote_in_filter_value',
            recovery: { hint: expect.stringContaining('Pair') },
          },
        },
      });
      expect(contentText(result)).toContain('unmatched_quote_in_filter_value');
      expect(contentText(result)).toContain('Pair');
    });

    it('converts native string filters and joins the empty-result notice', async () => {
      const { result, fetchMock } = await run(
        'doi:https://doi.org/10.1136/bmj.n160,title.search:"graph, neural"',
      );
      expect(result.isError).toBeFalsy();
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
        'doi:https://doi.org/10.1136/bmj.n160,title.search:"graph, neural"',
      );
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('Converted native filter string'),
      });
      expect(contentText(result)).toContain('Converted native filter string');
      expect(contentText(result)).toContain('No matches');
    });

    it.each([
      ['title.search:graph,title.search:review', 'duplicate_filter_string_key'],
      ['title.search:graph, rag', 'invalid_filter_string'],
      ['title.search:graph "neural', 'invalid_filter_string'],
      [' ', 'invalid_filter_string'],
      [':value', 'invalid_filter_string'],
      ['type:article,', 'invalid_filter_string'],
    ])('rejects ambiguous native filters %j without a request', async (filters, reason) => {
      const { result, fetchMock } = await run(filters);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason, recovery: { hint: expect.stringContaining('record object') } },
        },
      });
      expect(contentText(result)).toContain(reason);
      expect(contentText(result)).toContain('record object');
    });

    it('restores record-only validation when conversion is disabled', async () => {
      mockConfig.filterStringInput = false;
      const rejected = await run('issn:0920-8542');
      expect(rejected.result.isError).toBe(true);
      expect(rejected.fetchMock).not.toHaveBeenCalled();
      const accepted = await run({ issn: '0920-8542' });
      expect(accepted.result.isError).toBeFalsy();
      expect(contentText(accepted.result)).not.toContain('Converted');
    });

    it.each([true, false])(
      'retains framework representation repairs with conversion=%s',
      async (enabled) => {
        mockConfig.filterStringInput = enabled;
        for (const filters of [
          { publication_year: 2020 },
          '{"publication_year":"2020"}',
          '  {"publication_year":"2020"}',
        ]) {
          const { result, fetchMock } = await run(filters);
          expect(result.isError).toBeFalsy();
          expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
            'publication_year:2020',
          );
          expect(contentText(result)).not.toContain('Converted native');
        }
        /**
         * The framework repairs one representation layer, the JSON string, not its values too: the
         * filters normalization reads the integer inside it, and with OPENALEX_FILTER_RECORD_REPAIR
         * off the call is refused before any request, as it was before that normalization.
         */
        const nestedRepair = await run('  {"publication_year":2020}');
        expect(nestedRepair.result.isError).toBeFalsy();
        expect(
          new URL(String(nestedRepair.fetchMock.mock.calls[0]?.[0])).searchParams.get('filter'),
        ).toBe('publication_year:2020');
        mockConfig.filterRecordRepair = false;
        const unrepaired = await run('  {"publication_year":2020}');
        expect(unrepaired.result.isError).toBe(true);
        expect(unrepaired.fetchMock).not.toHaveBeenCalled();
      },
    );

    it('does not admit a caller-supplied normalization wrapper or leak wrapper paths', async () => {
      // String-only validation; the record repair's reading of the same shapes is tested in gh #136.
      mockConfig.filterRecordRepair = false;
      const forged = await run({ value: { type: 'article' }, converted: true });
      expect(forged.result.isError).toBe(true);
      expect(forged.fetchMock).not.toHaveBeenCalled();
      const invalid = await run({ publication_year: { nested: true } });
      expect(invalid.result.isError).toBe(true);
      expect(contentText(invalid.result)).toContain('filters.publication_year');
      expect(contentText(invalid.result)).not.toContain('filters.value.publication_year');
    });

    it('preserves record value bytes and distinct aliases that AND upstream', async () => {
      const { result, fetchMock } = await run(
        'year:2020,publication_year:2024,title.search: graph  neural ',
      );
      expect(result.isError).toBeFalsy();
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
        'publication_year:2020,publication_year:2024,title.search: graph  neural ',
      );
    });

    it('advertises the canonical record schema in both JSON Schema modes', () => {
      const canonical = z.record(z.string(), z.string()).optional();
      for (const io of ['input', 'output'] as const) {
        const schema = z.toJSONSchema(searchEntitiesTool.input, { io });
        const expected = z.toJSONSchema(canonical, { io });
        const field = schema.properties?.filters;
        expect(field).toEqual(
          expect.objectContaining({
            type: 'object',
            propertyNames: { type: 'string' },
            additionalProperties: { type: 'string' },
          }),
        );
        const { description: _description, ...actual } = field as Record<string, unknown>;
        const { $schema: _schema, ...projection } = expected;
        expect(actual).toEqual(projection);
        expect(schema.required).not.toContain('filters');
      }
    });

    it('keeps conversion provenance isolated across concurrent canonical and alias calls', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });
      const aliasArgs = { entity_type: 'works' as const, filter: 'type:article' };
      const results = await Promise.all([
        runToolContract(searchEntitiesTool, aliasArgs),
        runToolContract(searchEntitiesTool, { entity_type: 'works', filters: { type: 'article' } }),
        runToolContract(searchEntitiesTool, { entity_type: 'works', filters: 'type:article' }),
      ]);
      for (const [index, result] of results.entries()) {
        expect(result.isError).toBeFalsy();
        expect(contentText(result).includes('Converted native filter string')).toBe(index !== 1);
        expect(
          String((result.structuredContent as { notice?: string })?.notice).includes(
            'Converted native filter string',
          ),
        ).toBe(index !== 1);
      }
      const conflictArgs = {
        entity_type: 'works' as const,
        filter: 'type:article',
        filters: { type: 'book' },
      };
      const conflict = await runToolContract(searchEntitiesTool, conflictArgs);
      expect(conflict.isError).toBe(true);
    });

    it('logs successful conversion and counts it without caller values in attributes', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 25, next_cursor: null },
        results: [{ id: 'W1', display_name: null }],
      });
      const ctx = createMockContext();
      const log = vi.spyOn(ctx.log, 'info');
      await searchEntitiesTool.handler(
        searchEntitiesTool.input.parse({ entity_type: 'works', filters: 'type:article' }),
        ctx,
      );
      expect(log).toHaveBeenCalledWith('Converted native filter string', {
        tool: 'openalex_search_entities',
      });
      expect(conversionMetrics.add).toHaveBeenCalledExactlyOnceWith(1, {
        'mcp.tool.name': 'openalex_search_entities',
      });
    });

    it.each([
      ['pagination', { cursor: 'past-end' }, [], 'Pagination exhausted'],
      [
        'possibly capped array',
        {},
        [{ id: 'W1', display_name: null, authorships: authorships(100) }],
        'author list may be longer',
      ],
      [
        'slice past end',
        { id: 'W1', slice: { field: 'referenced_works', offset: 3 } },
        [{ id: 'W1', display_name: null, referenced_works: ['W2'] }],
        'past the end',
      ],
    ])(
      'joins conversion with %s and accounting on both surfaces',
      async (_label, extra, records, existingNotice) => {
        mockSearch.mockImplementation(async (...args: unknown[]) => {
          const [, ctx] = args as [SearchParams, Context];
          ctx.enrich({ budget: { costUsd: 0.001, remainingUsd: 0.999, resetsInSeconds: 10 } });
          return {
            meta: { count: records.length, per_page: 25, next_cursor: null },
            results: records,
          };
        });
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          filters: 'type:article',
          ...extra,
        });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          notice: expect.stringContaining('Converted native filter string'),
          budget: { costUsd: 0.001, remainingUsd: 0.999 },
        });
        expect(String((result.structuredContent as { notice?: string })?.notice)).toContain(
          existingNotice,
        );
        expect(contentText(result)).toContain(existingNotice);
        expect(contentText(result)).toContain('Converted native filter string');
        expect(contentText(result)).toContain('0.001');
      },
    );

    it('sends a comma in a .search.exact value quoted rather than refusing it (gh #113)', async () => {
      const { result, sentFilter } = await run({ 'title.search.exact': 'cats, dogs' });
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe('filter=title.search.exact%3A%22cats%2C+dogs%22');
    });

    it('sends a comma in a raw_affiliation_strings value quoted rather than refusing it (gh #115)', async () => {
      const { result, sentFilter } = await run({
        raw_affiliation_strings: 'University of California, Berkeley',
      });
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=raw_affiliation_strings%3A%22University+of+California%2C+Berkeley%22',
      );
    });

    it('sends a multi-word name on an exact-match key as one quoted phrase (gh #115)', async () => {
      const { result, sentFilter } = await run({
        'awards.funder_display_name': 'National Science Foundation',
      });
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=awards.funder_display_name%3A%22National+Science+Foundation%22',
      );
    });

    /** Matched by word, so a comma value on it was refused as `comma_in_filter_value`. (gh #169) */
    it('answers an awards investigator institution holding a comma, on both surfaces (gh #169)', async () => {
      const { result, sentFilter } = await run(
        { 'lead_investigator.affiliation.name': 'University of California, Berkeley' },
        'awards',
        {
          meta: { count: 14_554, per_page: 25 },
          results: [{ id: 'https://openalex.org/G1', display_name: 'Kelp forests' }],
        },
      );
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=lead_investigator.affiliation.name%3A%22University+of+California%2C+Berkeley%22',
      );
      expect(result.structuredContent).toMatchObject({
        meta: { count: 14_554 },
        results: [{ id: 'https://openalex.org/G1' }],
      });
      expect(contentText(result)).toContain('Kelp forests');
      expect(contentText(result)).toContain('https://openalex.org/G1');
    });

    it('sends converted country and language values, echoing the caller spelling', async () => {
      const filters = { 'authorships.institutions.country_code': 'DEU+FRA', language: 'English' };
      const { result, sentFilter } = await run(filters);

      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=authorships.institutions.country_code%3ADE+FR%2Clanguage%3Aen',
      );
      const { echo } = result.structuredContent as { echo: string };
      expect(echo).toContain(JSON.stringify(filters));
      expect(contentText(result)).toContain(JSON.stringify(filters));
    });

    it('sends an OR of multi-word country and language names as codes', async () => {
      const { result, sentFilter } = await run({
        'authorships.institutions.country_code': 'South Korea|Japan',
        language: 'Scottish Gaelic|English',
      });

      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=authorships.institutions.country_code%3AKR%7CJP%2Clanguage%3Agd%7Cen',
      );
    });

    it('fails a country that cannot be a code as invalid_country_code before any request', async () => {
      const { fetchMock, result } = await run({
        'authorships.institutions.country_code': 'Narnia',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_country_code',
            recovery: { hint: expect.stringContaining('ISO 3166-1 alpha-2') },
          },
        },
      });
      expect(contentText(result)).toContain('"Narnia" is not a country code');
      expect(contentText(result)).toContain('invalid_country_code');
    });

    it('declares invalid_country_code as a service-thrown ValidationError', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'invalid_country_code');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it.each(['col_LV29j8URoX', '!col_LV29j8URoX', 'col_LV29j8URoX|GB'])(
      'sends the country group %s as written (gh #189)',
      async (value) => {
        const { fetchMock, result } = await run({ 'authorships.institutions.country_code': value });
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
          `authorships.institutions.country_code:${value}`,
        );
      },
    );

    it('fails a collection OpenAlex does not hold as a filter value to fix (gh #189)', async () => {
      const { result } = await run({
        'authorships.institutions.country_code': `${UNKNOWN_COLLECTION}|GB`,
      });
      expectUnknownCollectionFailure(result, searchEntitiesTool, (failed) =>
        readMarkdown(contentText(failed)),
      );
    });

    it('lists the country groups in both recoveries that take one (gh #189)', () => {
      expectCountryGroupRecoveries(searchEntitiesTool);
    });

    it('fails a value mixing "|" with an AND "+" before any request (gh #107)', async () => {
      const { fetchMock, result } = await run({
        'authorships.institutions.country_code': 'DE|FR+US',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'mixed_and_or_in_filter_value',
            recovery: { hint: expect.stringContaining('"institutions.country_code": "US"') },
          },
        },
      });
      expect(readMarkdown(contentText(result))).toContain('mixes "|" (OR) with an AND operator');
      expect(readMarkdown(contentText(result))).toContain('mixed_and_or_in_filter_value');
    });

    it('declares mixed_and_or_in_filter_value as a service-thrown ValidationError', () => {
      const entry = searchEntitiesTool.errors?.find(
        (e) => e.reason === 'mixed_and_or_in_filter_value',
      );
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it('refuses a quoted-phrase value carrying a stray double quote before any request', async () => {
      const { fetchMock, result } = await run({
        raw_affiliation_strings: 'Harvard", publication_year:1800, display_name:"x',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'quote_in_filter_value',
            recovery: { hint: expect.stringContaining('Remove the double quote') },
          },
        },
      });
      expect(contentText(result)).toContain('quote_in_filter_value');
    });

    it('declares quote_in_filter_value as a service-thrown ValidationError', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'quote_in_filter_value');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it.each(FILTER_PREFLIGHT_CASES)(
      'fails $reason before any request, with its declared recovery (gh #178, #179)',
      async (testCase) => {
        const outcome = await run(testCase.filters, testCase.entityType);
        expectFilterPreflightFailure(outcome, searchEntitiesTool, testCase, (result) =>
          readMarkdown(contentText(result)),
        );
      },
    );

    it('says a Wikidata list too long for every spelling went out in one (gh #182)', async () => {
      const { result } = await run({ 'ids.wikidata': wikidataPages(26) }, 'funders');
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(STORED_WIKIDATA_LIST_NOTICE),
      });
      expect(contentText(result)).toContain(STORED_WIKIDATA_LIST_NOTICE);

      const short = await run({ 'ids.wikidata': wikidataPages(25) }, 'funders');
      expect(short.result.isError).toBeFalsy();
      expect(contentText(short.result)).not.toContain('every spelling');
    });

    it('sends a bare ROR as its URL, and says so when a list has no room for them (gh #185)', async () => {
      const short = await run(bareRorFilters('a'), 'funders');
      expect(short.result.isError).toBeFalsy();
      expect(String(short.fetchMock.mock.calls[0]?.[0])).toContain('https%3A%2F%2Fror.org%2F');
      expect(contentText(short.result)).not.toContain('longer than OpenAlex accepts');

      const { fetchMock, result } = await run(bareRorFilters(), 'funders');
      expect(result.isError).toBeFalsy();
      expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain('ror.org');
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(UNMATCHED_ROR_NOTICE),
      });
      expect(result.structuredContent).not.toHaveProperty('unmatchedRorKeys');
      expect(contentText(result)).toContain(UNMATCHED_ROR_NOTICE);
    });

    /** The rewrite table lives in the service suite; these prove this tool reaches it. */
    describe('numeric ranges (gh #133)', () => {
      const RANGE_RECOVERY =
        'Write the bound as a non-negative decimal number: >=N, <=N, >N, <N, a..b, a.., or ..b, low bound first. "!" negates an exact value or a closed range a..b on every numeric field.';

      it('sends ">=50" on cited_by_count as the hyphen range "50-"', async () => {
        const { fetchMock, result } = await run({ cited_by_count: '>=50' });
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
          'cited_by_count:50-',
        );
      });

      it('rewrites a native filter string the same way', async () => {
        const { fetchMock, result } = await run('cited_by_count:>=50');
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
          'cited_by_count:50-',
        );
      });

      it('refuses a negative bound as invalid_range_in_filter_value before any request', async () => {
        const { fetchMock, result } = await run({ cited_by_count: '>=-1' });
        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: expect.stringContaining('Filter "cited_by_count" value ">=-1"'),
            data: { reason: 'invalid_range_in_filter_value', recovery: { hint: RANGE_RECOVERY } },
          },
        });
        const text = readMarkdown(contentText(result));
        expect(text).toContain('Filter "cited_by_count" value ">=-1"');
        expect(text).toContain(RANGE_RECOVERY);
        expect(text).toContain('invalid_range_in_filter_value');
      });

      it('declares invalid_range_in_filter_value as a service-thrown ValidationError', () => {
        const entry = searchEntitiesTool.errors?.find(
          (e) => e.reason === 'invalid_range_in_filter_value',
        );
        expect(entry).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          thrownBy: 'service',
        });
      });
    });

    describe('filters record normalization (gh #136)', () => {
      const QUOTED_KEY_NOTICE =
        'Read `filters` as string values under dotted keys: quoted keys unwrapped to `"is_oa"`.';
      const NATIVE_NOTICE = 'Converted native filter string to a filters record object.';

      it('sets the native-string and quoted-key notices together on one call', async () => {
        const { fetchMock, result } = await run("'is_oa':true");
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
          'is_oa:true',
        );
        const { notice } = result.structuredContent as { notice: string };
        expect(notice).toContain(NATIVE_NOTICE);
        expect(notice).toContain(QUOTED_KEY_NOTICE);
        expect(notice.indexOf(NATIVE_NOTICE)).toBeLessThan(notice.indexOf(QUOTED_KEY_NOTICE));
        expect(contentText(result)).toContain(NATIVE_NOTICE);
        expect(contentText(result)).toContain(QUOTED_KEY_NOTICE);
      });

      /** With the switch on, a forged wrapper is a record like any other: its keys are filters. */
      it.each([
        [
          { value: { type: 'article' }, converted: true },
          'value.type:article,converted:true',
          'converted',
        ],
        [
          { value: { type: 'article' }, fromNativeString: true },
          'value.type:article,fromNativeString:true',
          'fromNativeString',
        ],
      ])(
        'reads the wrapper shape %j as filters, never as provenance',
        async (filters, sent, flag) => {
          const { fetchMock, result } = await run(filters);
          expect(result.isError).toBeFalsy();
          expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('filter')).toBe(
            sent,
          );
          const repairs = `Read \`filters\` as string values under dotted keys: booleans sent as "true"/"false" at \`"${flag}"\`; nested objects flattened to \`"value.type"\`.`;
          const { notice } = result.structuredContent as { notice: string };
          expect(notice).toContain(repairs);
          expect(contentText(result)).toContain(repairs);
          expect(notice).not.toContain(NATIVE_NOTICE);
          expect(contentText(result)).not.toContain(NATIVE_NOTICE);
        },
      );

      it('names caller paths, never wrapper paths, when a forged shape is refused', async () => {
        const repairs = await run({ value: { type: 'article' }, repairs: [] });
        expect(repairs.result.isError).toBe(true);
        expect(repairs.fetchMock).not.toHaveBeenCalled();
        expect(contentText(repairs.result)).toContain('filters.repairs: Filter value is an array');

        const nested = await run({ publication_year: { nested: null } });
        expect(nested.result.isError).toBe(true);
        expect(nested.fetchMock).not.toHaveBeenCalled();
        expect(contentText(nested.result)).toContain(
          'filters.publication_year.nested: Filter value is null',
        );
        expect(contentText(nested.result)).not.toContain('filters.value.');
      });

      /**
       * `tools/list` is unchanged on every filter-taking tool: with `description` keys set
       * aside, `filters` is the canonical string record in both JSON Schema modes.
       */
      it('advertises the canonical record schema on all four filter-taking tools', async () => {
        const [{ analyzeTrendsTool }, { resolveNameTool }, { getCitationGraphTool }] =
          await Promise.all([
            import('@/mcp-server/tools/definitions/analyze-trends.tool.js'),
            import('@/mcp-server/tools/definitions/resolve-name.tool.js'),
            import('@/mcp-server/tools/definitions/citation-graph.tool.js'),
          ]);
        const withoutDescriptions = (node: unknown): unknown =>
          typeof node === 'object' && node !== null
            ? Object.fromEntries(
                Object.entries(node)
                  .filter(([key]) => key !== 'description')
                  .map(([key, value]) => [key, withoutDescriptions(value)]),
              )
            : node;
        for (const definition of [
          searchEntitiesTool,
          analyzeTrendsTool,
          resolveNameTool,
          getCitationGraphTool,
        ]) {
          for (const io of ['input', 'output'] as const) {
            const schema = z.toJSONSchema(definition.input, { io });
            expect(withoutDescriptions(schema.properties?.filters), definition.name).toStrictEqual({
              type: 'object',
              propertyNames: { type: 'string' },
              additionalProperties: { type: 'string' },
            });
            expect(schema.required, definition.name).not.toContain('filters');
          }
        }
      });
    });
  });

  /**
   * `select` aliases resolve in the service, before the request; the record carries the
   * upstream key on both surfaces. These run the real service against routed fetches.
   */
  describe('select aliases through the real service (gh #97)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const contentText = (result: { content?: { type: string; text?: string }[] }) =>
      (result.content ?? []).map((block) => block.text ?? '').join('\n');

    /** Route `mockSearch` to the real service; `fetch` answers only the listed paths. */
    async function useRealService(routes: Record<string, unknown>) {
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        const body = url.hostname === 'api.openalex.org' ? routes[url.pathname] : undefined;
        return body === undefined
          ? Promise.reject(new Error(`unmocked fetch: ${url.pathname}`))
          : Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      });
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
      return fetchMock;
    }

    const sentSelect = (fetchMock: ReturnType<typeof vi.fn>) =>
      new URL(String(fetchMock.mock.calls.at(-1)?.[0])).searchParams.get('select');

    const psychMed = {
      id: 'https://openalex.org/S71144982',
      display_name: 'Psychological Medicine',
      host_organization_name: 'Cambridge University Press',
    };

    it.each([
      ['list', { query: 'psychological medicine' }, '/sources'],
      ['id', { id: 'S71144982' }, '/sources/S71144982'],
    ] as const)(
      'returns host_organization_name for select ["publisher"] on the %s path, on both surfaces',
      async (_path, args, route) => {
        const fetchMock = await useRealService({
          [route]:
            route === '/sources'
              ? { meta: { count: 1, per_page: 25 }, results: [psychMed] }
              : psychMed,
        });

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'sources',
          select: ['publisher'],
          ...args,
        });

        expect(result.isError).toBeFalsy();
        expect(sentSelect(fetchMock)).toBe('id,display_name,host_organization_name');
        expect(result.structuredContent).toMatchObject({ results: [psychMed] });
        expect(contentText(result)).toContain('Cambridge University Press');
      },
    );

    it('returns host_organization_name and summary_stats for ["publisher", "h_index"]', async () => {
      const record = { ...psychMed, summary_stats: { h_index: 220 } };
      const fetchMock = await useRealService({ '/sources/S71144982': record });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'sources',
        id: 'S71144982',
        select: ['publisher', 'h_index'],
      });

      expect(sentSelect(fetchMock)).toBe('id,display_name,host_organization_name,summary_stats');
      expect(result.structuredContent).toMatchObject({ results: [record] });
      expect(contentText(result)).toContain('Cambridge University Press');
      expect(contentText(result)).toContain('220');
    });

    it('documents the sources publisher alias on select', () => {
      const description = searchEntitiesTool.input.shape.select.description ?? '';
      expect(description).toContain('`publisher` returns `host_organization_name`');
    });
  });

  /**
   * `author_list` is derived in the service from the `authorships` it requests, before the
   * page is built. These run the real service against an upstream fake that projects each
   * record to the `select` it receives, as OpenAlex does, so the derivation, the page, and the
   * slice handler all see what a caller would.
   */
  describe('author_list through the real service (gh #102)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const bare = (id: string) => id.replace('https://openalex.org/', '');

    type Window = {
      id: string;
      field: string;
      offset: number;
      shown: number;
      total: number;
      possibly_capped: boolean;
      next: { tool: string; arguments: Record<string, unknown> } | null;
    };
    type Structured = {
      results: EntityRecord[];
      notice?: string;
      windows?: Window[];
    };

    /** A record as OpenAlex would return it for a comma-joined `select` (all fields without one). */
    function project(record: EntityRecord, select: string | null): EntityRecord {
      if (select === null) return record;
      const fields = select.split(',');
      return Object.fromEntries(
        Object.entries(record).filter(([key]) => fields.includes(key)),
      ) as EntityRecord;
    }

    /**
     * Serve `records` as upstream works: `/works/{id}` by bare ID, and `/works` as the
     * `openalex` filter's ID set (in reverse, as OpenAlex orders an ID set) or the first
     * `per_page` records. `/authors` answers the 400 OpenAlex gives an unknown select field;
     * any other request rejects.
     */
    function serveUpstream(records: EntityRecord[]) {
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        if (url.hostname !== 'api.openalex.org') {
          return Promise.reject(new Error(`unmocked fetch: ${url.href}`));
        }
        const select = url.searchParams.get('select');
        const json = (body: unknown, status = 200) =>
          Promise.resolve(new Response(JSON.stringify(body), { status }));
        if (url.pathname.startsWith('/works/')) {
          const record = records.find((r) => bare(r.id) === url.pathname.slice('/works/'.length));
          return record
            ? json(project(record, select))
            : Promise.resolve(new Response('<!doctype html>', { status: 404 }));
        }
        if (url.pathname === '/works') {
          const ids = /^openalex:(.+)$/.exec(url.searchParams.get('filter') ?? '')?.[1];
          const page = ids
            ? records.filter((r) => ids.split('|').includes(bare(r.id))).reverse()
            : records.slice(0, Number(url.searchParams.get('per_page')));
          return json({
            meta: { count: page.length, per_page: page.length, next_cursor: null },
            results: page.map((record) => project(record, select)),
          });
        }
        if (url.pathname === '/authors') {
          return json(
            {
              error: 'Invalid query parameters error.',
              message: `${select?.split(',').at(-1)} is not a valid select field. Valid fields: id, display_name, orcid.`,
            },
            400,
          );
        }
        return Promise.reject(new Error(`unmocked fetch: ${url.href}`));
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    async function useRealService(records: EntityRecord[]) {
      const fetchMock = serveUpstream(records);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
      return fetchMock;
    }

    const sentSelect = (fetchMock: ReturnType<typeof vi.fn>) =>
      new URL(String(fetchMock.mock.calls.at(-1)?.[0])).searchParams.get('select');

    /** Upstream works with `count` slim authorships each, ORCIDs on every third author. */
    const upstreamWork = (n: number, count: number) =>
      workWithAuthorships(n, count, (i) => ({
        ...slimAuthorship(i),
        author: {
          ...(slimAuthorship(i).author as Record<string, unknown>),
          ...(i % 3 === 0 && {
            orcid: `https://orcid.org/0000-0002-0000-${String(i).padStart(4, '0')}`,
          }),
        },
        institutions: [{ id: 'https://openalex.org/I1', display_name: 'Some University' }],
      }));
    const expectedList = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `https://openalex.org/A${9_000_000 + i}`,
        display_name: `Author ${i}`,
        orcid:
          i % 3 === 0 ? `https://orcid.org/0000-0002-0000-${String(i).padStart(4, '0')}` : null,
      }));

    it.each(['authorships', 'author_list'])(
      'returns and walks every stored singleton %s entry with cap uncertainty and finite continuation',
      async (field) => {
        const fetchMock = await useRealService([upstreamWork(1, 5000)]);
        const whole = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W3000000001',
          select: [field],
        });
        expect(whole.isError).toBeFalsy();
        expect((whole.structuredContent as Structured).results[0]?.[field]).toHaveLength(5000);
        expect((whole.structuredContent as Structured).windows).toEqual([
          {
            id: 'W3000000001',
            field,
            offset: 0,
            shown: 5000,
            total: 5000,
            possibly_capped: true,
            next: null,
          },
        ]);

        type SearchArgs = Parameters<typeof runToolContract<typeof searchEntitiesTool>>[1];
        let args: SearchArgs | undefined = {
          entity_type: 'works',
          id: 'W3000000001',
          slice: { field, offset: 0, limit: 1500 },
        };
        const seen: string[] = [];
        let calls = 0;
        while (args && calls < 100) {
          const result = await runToolContract(searchEntitiesTool, args);
          expect(result.isError).toBeFalsy();
          const structured = result.structuredContent as Structured;
          const window = structured.windows?.[0];
          expect(window).toMatchObject({
            field,
            offset: seen.length,
            shown: Math.min(1500, 5000 - seen.length),
            total: 5000,
            possibly_capped: true,
          });
          const text = textOf(result);
          expect(text).toContain('5,000');
          expect(text).toContain('stored entries');
          expect(structured.notice).toContain('snapshots cannot recover');
          if (window?.next) expect(text).toContain(JSON.stringify(window.next.arguments));
          const items = structured.results[0]?.[field] as Record<string, unknown>[];
          const renderedAuthors = [
            ...text.matchAll(/^- \[(\d+)\] (?:author\.)?id: (https:\/\/openalex\.org\/A\d+),/gm),
          ].map((match) => [Number(match[1]), match[2]]);
          expect(renderedAuthors).toEqual(
            Array.from({ length: items.length }, (_, index) => [
              seen.length + index,
              `https://openalex.org/A${9_000_000 + seen.length + index}`,
            ]),
          );
          for (const item of items)
            seen.push(
              String(field === 'author_list' ? item.id : (item.author as { id: string }).id),
            );
          args = window?.next?.arguments as SearchArgs | undefined;
          calls++;
        }
        expect(calls).toBe(4);
        expect(seen).toHaveLength(5000);
        expect(new Set(seen).size).toBe(5000);
        expect(seen[0]).toBe('https://openalex.org/A9000000');
        expect(seen.at(-1)).toBe('https://openalex.org/A9004999');
        expect(seen).toEqual(
          Array.from({ length: 5000 }, (_, index) => `https://openalex.org/A${9_000_000 + index}`),
        );
        const past = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W3000000001',
          slice: { field, offset: 5001 },
          select: ['doi'],
        });
        expect(past.isError).toBeFalsy();
        expect(past.structuredContent).toMatchObject({
          results: [{ [field]: [] }],
          windows: [{ offset: 5001, total: 5000, shown: 0, possibly_capped: true, next: null }],
          notice: expect.stringContaining('past the end'),
        });
        expect(textOf(past)).toContain('5,000');
        expect(textOf(past)).toContain('`select` was not applied');
        expect(fetchMock).toHaveBeenCalledTimes(calls + 2);
      },
    );

    it.each([
      ['list', { filters: { 'title.search': 'collaboration' } }],
      ['id', { id: 'W3000000001' }],
    ] as const)(
      'returns author_list in place of authorships on the %s path, on both surfaces',
      async (_path, args) => {
        const fetchMock = await useRealService([upstreamWork(1, 4)]);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          select: ['author_list'],
          ...args,
        });

        expect(result.isError).toBeFalsy();
        expect(sentSelect(fetchMock)).toBe('id,display_name,authorships');
        const structured = result.structuredContent as Structured;
        expect(structured.results).toEqual([
          {
            id: 'https://openalex.org/W3000000001',
            display_name: 'Collaboration paper 1',
            author_list: expectedList(4),
          },
        ]);
        const text = textOf(result);
        expect(text).toContain('**Author List:**');
        expect(text).toContain(
          '- [0] id: https://openalex.org/A9000000, display_name: Author 0, orcid: https://orcid.org/0000-0002-0000-0000',
        );
        expect(text).toContain(
          '- [1] id: https://openalex.org/A9000001, display_name: Author 1, orcid: —',
        );
        expect(text).not.toContain('Authorships');
        expect(text).not.toContain('Some University');
      },
    );

    /** One window entry per author array of exactly 100 on a list record; never on a lookup. */
    it('windows only the 100-entry author_list on a list page of 99, 100, and 101', async () => {
      const works = [upstreamWork(1, 99), upstreamWork(2, 100), upstreamWork(3, 101)];
      await useRealService(works);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { 'title.search': 'collaboration' },
        select: ['author_list'],
      });

      const structured = result.structuredContent as Structured;
      expect(structured.results.map((r) => (r.author_list as unknown[]).length)).toEqual([
        99, 100, 101,
      ]);
      const continuation = {
        tool: 'openalex_search_entities',
        arguments: {
          entity_type: 'works',
          id: 'W3000000002',
          slice: { field: 'author_list', offset: 100 },
        },
      };
      expect(structured.windows).toEqual([
        {
          id: 'W3000000002',
          field: 'author_list',
          offset: 0,
          shown: 100,
          total: 100,
          possibly_capped: true,
          next: continuation,
        },
      ]);
      expect(structured.notice).toMatch(
        /1 record\(s\) carry exactly 100 authorships or author_list/,
      );
      const text = textOf(result);
      expect(text).toContain(
        `**Window:** W3000000002 \`author_list\` — offset 0, 100 shown of 100 — possibly capped`,
      );
      expect(text).toContain(JSON.stringify(continuation.arguments));
      expect(text).not.toContain('**Window:** W3000000001');
      expect(text).not.toContain('**Window:** W3000000003');
    });

    it.each([99, 100, 101])(
      'never windows a %i-entry author_list on an id lookup',
      async (count) => {
        await useRealService([upstreamWork(1, count)]);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W3000000001',
          select: ['author_list'],
        });

        const structured = result.structuredContent as Structured;
        expect(structured.results[0]?.author_list).toHaveLength(count);
        expect(structured).not.toHaveProperty('windows');
        expect(structured.notice).toBeUndefined();
        expect(textOf(result)).not.toContain('**Window:**');
      },
    );

    describe('slice', () => {
      const record = upstreamWork(1_858_542_512, 2932);
      const id = bare(record.id);

      it('pages a 2,932-author author_list to the end with no gap or overlap', async () => {
        const fetchMock = await useRealService([record]);
        const collected: unknown[] = [];
        const windows: Window[] = [];
        let offset: number | undefined = 0;
        let calls = 0;
        while (offset !== undefined && calls < 50) {
          const result = await runToolContract(searchEntitiesTool, {
            entity_type: 'works',
            id,
            slice: { field: 'author_list', offset, limit: 1000 },
          });
          calls++;
          expect(result.isError).toBeFalsy();
          expect(sentSelect(fetchMock)).toBe('id,display_name,authorships');
          const structured = result.structuredContent as Structured;
          expect(Object.keys(structured.results[0] ?? {})).toEqual([
            'id',
            'display_name',
            'author_list',
          ]);
          const items = structured.results[0]?.author_list as unknown[];
          collected.push(...items);
          const [window] = structured.windows ?? [];
          if (!window) throw new Error('slice returned no window');
          windows.push(window);
          expect(window).toMatchObject({ field: 'author_list', offset, total: 2932 });
          expect(textOf(result)).toContain(`**Window:** ${id} \`author_list\` — offset ${offset}`);
          const next = window.next?.arguments.slice as
            | { field: string; offset: number; limit: number }
            | undefined;
          if (next)
            expect(next).toEqual({ field: 'author_list', offset: offset + 1000, limit: 1000 });
          offset = next?.offset;
        }

        expect(collected).toEqual(expectedList(2932));
        expect(windows.map((window) => window.shown)).toEqual([1000, 1000, 932]);
        expect(windows.at(-1)?.next).toBeNull();
      });

      it('returns an empty final window past the end of author_list', async () => {
        await useRealService([record]);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'author_list', offset: 5000 },
        });

        const structured = result.structuredContent as Structured;
        expect(structured.results[0]?.author_list).toEqual([]);
        expect(structured.windows).toEqual([
          expect.objectContaining({ field: 'author_list', offset: 5000, shown: 0, next: null }),
        ]);
        expect(structured.notice).toContain('past the end of `author_list`, which holds 2932');
      });

      it('returns all 2,932 author_list entries on an id lookup, with no window', async () => {
        await useRealService([record]);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          select: ['author_list'],
        });

        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as Structured;
        expect(structured.results[0]?.author_list).toEqual(expectedList(2932));
        expect(structured).not.toHaveProperty('windows');
        expect(textOf(result)).toContain('- [2931] id: https://openalex.org/A9002931,');
      });

      it('returns entries 100–199 for offset 100, limit 100, continuing at offset 200', async () => {
        await useRealService([record]);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'author_list', offset: 100, limit: 100 },
        });

        const structured = result.structuredContent as Structured;
        expect(structured.results[0]?.author_list).toEqual(expectedList(2932).slice(100, 200));
        const next = {
          tool: 'openalex_search_entities',
          arguments: {
            entity_type: 'works',
            id,
            slice: { field: 'author_list', offset: 200, limit: 100 },
          },
        };
        expect(structured.windows).toEqual([
          {
            id,
            field: 'author_list',
            offset: 100,
            shown: 100,
            total: 2932,
            possibly_capped: false,
            next,
          },
        ]);
        const text = textOf(result);
        expect(text).toContain('- [100] id: https://openalex.org/A9000100,');
        expect(text).toContain('- [199] id: https://openalex.org/A9000199,');
        expect(text).not.toContain('- [200] ');
        expect(text).toContain(JSON.stringify(next.arguments));
      });
    });

    it('returns every author_list record of a page past 64,000 bytes', async () => {
      const works = Array.from({ length: 30 }, (_, n) => upstreamWork(n, 98));
      await useRealService(works);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { 'title.search': 'collaboration' },
        per_page: 30,
        select: ['author_list'],
      });

      expect(result.isError).toBeFalsy();
      expect(contentTextBytes(result.content)).toBeGreaterThan(64_000);
      const structured = result.structuredContent as Structured;
      expect(structured.results).toHaveLength(30);
      for (const record of structured.results) {
        expect(Object.keys(record)).toEqual(['id', 'display_name', 'author_list']);
        expect(record.author_list).toEqual(expectedList(98));
      }
      expect(structured).not.toHaveProperty('omitted');
    });

    it('documents author_list on select, slice, and results', () => {
      const { shape } = searchEntitiesTool.input;
      expect(shape.select.description).toContain('`author_list` returns each author');
      expect(shape.select.description).toContain('neither the default nor `["*"]` includes it');
      expect(shape.slice.out.unwrap().shape.field.description).toContain('"author_list"');
      expect(searchEntitiesTool.output.shape.results.description).toContain('`author_list`');
    });

    it('forwards author_list untranslated on authors, where OpenAlex rejects it', async () => {
      const fetchMock = await useRealService([]);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'authors',
        query: 'einstein',
        select: ['author_list'],
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(new URL(String(fetchMock.mock.calls[0]?.[0])).pathname).toBe('/authors');
      expect(sentSelect(fetchMock)).toBe('id,display_name,author_list');
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_invalid_params' },
        },
      });
      expect(textOf(result)).toContain('author_list is not a valid select field');
      expect(textOf(result)).toContain('(reason upstream_invalid_params');
    });
  });

  /**
   * Semantic search ranks a candidate set and pages it with `page`; OpenAlex rejects a
   * cursor on a semantic query, and no other mode accepts `page`. Both mismatches are settled
   * locally so neither costs a round trip. (gh #71)
   */
  describe('semantic pagination (gh #71)', () => {
    const renderedText = (blocks: { type: string; text?: string }[] | undefined) =>
      (blocks ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

    it('forwards page to the service and leaves cursor unset', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'estimating groundwater recharge',
        search_mode: 'semantic',
        per_page: 3,
        page: 17,
      });

      await searchEntitiesTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ searchMode: 'semantic', page: 17, cursor: undefined }),
        ctx,
      );
    });

    it('rejects cursor in semantic mode on both surfaces before the round trip', async () => {
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'estimating groundwater recharge',
        search_mode: 'semantic',
        cursor: 'definitely-invalid',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'semantic_with_cursor',
            recovery: { hint: expect.stringContaining('page') },
          },
        },
      });
      expect(renderedText(result.content)).toContain('page');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it.each([
      ['an omitted search_mode', {}],
      ['keyword mode', { search_mode: 'keyword' }],
      ['exact mode', { search_mode: 'exact' }],
    ] as const)(
      'rejects page with %s on both surfaces before the round trip',
      async (_label, extra) => {
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          query: 'groundwater',
          page: 2,
          ...extra,
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'page_without_semantic',
              recovery: { hint: expect.stringContaining('cursor') },
            },
          },
        });
        expect(renderedText(result.content)).toContain('cursor');
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it('names sample as the other page-walked search in the page_without_semantic recovery', async () => {
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'groundwater',
        page: 2,
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'page_without_semantic',
            recovery: { hint: expect.stringMatching(/`sample`.*`seed`/) },
          },
        },
      });
      expect(readMarkdown(renderedText(result.content))).toMatch(/`sample`.*`seed`/);
    });

    it('accepts page 1 and rejects page 0 at the schema layer', () => {
      const first = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'groundwater',
        search_mode: 'semantic',
        page: 1,
      });
      expect(first.page).toBe(1);

      expect(() =>
        searchEntitiesTool.input.parse({
          entity_type: 'works',
          query: 'groundwater',
          search_mode: 'semantic',
          page: 0,
        }),
      ).toThrow();
    });

    it('discloses the candidate count on both surfaces for a semantic response', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 50, per_page: 3, next_cursor: null },
        results: [{ id: 'W001', display_name: 'Paper Alpha' }],
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'estimating groundwater recharge',
        search_mode: 'semantic',
        per_page: 3,
      });

      expect(result.isError).toBeFalsy();
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toMatch(/candidate/i);
      expect(notice).toContain('50');
      const rendered = renderedText(result.content);
      expect(rendered).toMatch(/candidate/i);
      expect(rendered).toContain('50');
    });

    /**
     * The candidate count is query-dependent — OpenAlex reports 70 for "groundwater recharge"
     * and serves candidates 51-55 on page 11 at per_page 5 — so the notice interpolates the real
     * count and asserts no fixed ceiling of its own. (gh #84)
     */
    it('reports a candidate count above 50 without claiming a 50-candidate ceiling', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 70, per_page: 5, next_cursor: null },
        results: [{ id: 'W2046654411', display_name: 'Groundwater recharge' }],
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'groundwater recharge',
        search_mode: 'semantic',
        per_page: 5,
        page: 11,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { notice?: string; meta: { count: number } };
      expect(structured.meta.count).toBe(70);
      const rendered = renderedText(result.content);
      for (const [surface, text] of [
        ['structuredContent.notice', structured.notice ?? ''],
        ['content[]', rendered],
      ] as const) {
        expect(text, surface).toMatch(/`meta\.count` \(70\)/);
        expect(text, surface).toMatch(/candidate/i);
        expect(text, surface).not.toMatch(/at most 50/i);
        expect(text, surface).not.toMatch(/\bceiling\b/i);
      }
    });

    /**
     * Semantic pages carry no `next_cursor`, so the notice is the only continuation signal: it
     * points at the next `page` only while `page × per_page < meta.count`. (gh #126)
     */
    describe('continuation pointer (gh #126)', () => {
      const candidates = (n: number, count = 70, per_page = 50): SearchResult => ({
        meta: { count, per_page, next_cursor: null },
        results: Array.from({ length: n }, (_, i) => ({
          id: `https://openalex.org/W${i + 1}`,
          display_name: `Candidate ${i + 1}`,
        })),
      });
      const call = (extra: Record<string, unknown>) =>
        runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          query: 'groundwater',
          search_mode: 'semantic',
          select: ['id'],
          ...extra,
        });
      /** Reader-visible text: code-span backticks dropped, as the CommonMark parse drops them. */
      const surfaces = (result: Awaited<ReturnType<typeof runToolContract>>) => [
        ((result.structuredContent as { notice?: string }).notice ?? '').replaceAll('`', ''),
        readMarkdown(renderedText(result.content)),
      ];

      it.each([
        ['an omitted page', {}],
        ['page 1', { page: 1 }],
      ])('points %s of 70 candidates at 50 per page to page 2', async (_label, extra) => {
        mockSearch.mockResolvedValue(candidates(50));
        const result = await call({ per_page: 50, ...extra });
        expect((result.structuredContent as { notice?: string }).notice).toContain(
          'Continue with `page: 2` for the rest of the candidates.',
        );
        for (const text of surfaces(result)) {
          expect(text).toContain('Continue with page: 2 for the rest of the candidates.');
        }
      });

      it.each([
        ['a short last page', 50, 20],
        ['a full last page', 35, 35],
      ])('carries no pointer on %s', async (_label, per_page, n) => {
        mockSearch.mockResolvedValue(candidates(n, 70, per_page));
        for (const text of surfaces(await call({ per_page, page: 2 }))) {
          expect(text).toContain('The candidate set ends on this page.');
          expect(text).not.toMatch(/page: \d/);
          expect(text).not.toContain('Reach the rest');
        }
      });

      it('carries the exhausted advice alone on the page past the last', async () => {
        mockSearch.mockResolvedValue(candidates(0));
        const result = await call({ per_page: 50, page: 3 });
        const [notice] = surfaces(result);
        expect(notice).toMatch(/^Pagination exhausted for /);
        for (const text of surfaces(result)) {
          expect(text).toContain('Stop paging');
          expect(text).not.toMatch(/candidate/i);
          expect(text).not.toMatch(/page: \d/);
        }
      });

      it.each([
        ['every candidate', 40, 40],
        ['no candidates', 0, 0],
      ])('carries no pointer on a first page holding %s', async (_label, count, n) => {
        mockSearch.mockResolvedValue(candidates(n, count));
        for (const text of surfaces(await call({ per_page: 50 }))) {
          expect(text).toContain(`meta.count (${count})`);
          expect(text).not.toMatch(/page: \d/);
          expect(text).not.toContain('Reach the rest');
        }
      });
    });

    it('states no fixed semantic candidate ceiling on any definition surface', () => {
      const schemaText = JSON.stringify([
        z.toJSONSchema(searchEntitiesTool.input),
        z.toJSONSchema(searchEntitiesTool.output),
        z.toJSONSchema(z.object(searchEntitiesTool.enrichment ?? {})),
        searchEntitiesTool.description,
      ]);
      expect(schemaText).not.toMatch(/at most 50 candidates/i);
      expect(schemaText).not.toMatch(/candidate count — at most/i);
      expect(schemaText).not.toMatch(/ceil\(50/);
      expect(schemaText).not.toMatch(/page 17 with per_page=3/);
      // The per-page bound is real and stays documented.
      expect(searchEntitiesTool.input.shape.per_page.description ?? '').toMatch(
        /at most 50 under search_mode "semantic"/,
      );
    });

    it.each([
      ['keyword', 'keyword'],
      ['exact', 'exact'],
    ])('leaves a %s response without a candidate-count notice', async (_label, searchMode) => {
      mockSearch.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'groundwater',
        search_mode: searchMode,
      });

      await searchEntitiesTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('declares query_too_long as a service-thrown InvalidParams reason', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'query_too_long');
      expect(entry?.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(entry?.thrownBy).toBe('service');
    });

    it('carries the query_too_long reason, upstream limit, and recovery from the service', async () => {
      mockSearch.mockRejectedValue(
        invalidParams('Your search is too long (1890 characters; the limit is 1500).', {
          reason: 'query_too_long',
        }),
      );

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'a'.repeat(1890),
        search_mode: 'semantic',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('the limit is 1500'),
          data: {
            reason: 'query_too_long',
            recovery: { hint: expect.stringMatching(/shorten/i) },
          },
        },
      });
    });

    it('puts no local length limit on query', () => {
      // The ceiling is upstream's to move; a local `.max()` would pin a number that has
      // already drifted from what OpenAlex enforces.
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'a'.repeat(5000),
        search_mode: 'semantic',
      });
      expect(input.query).toHaveLength(5000);
    });

    it('documents page alongside cursor and search_mode', () => {
      expect(searchEntitiesTool.input.shape.page.description ?? '').toMatch(/semantic/i);
      expect(searchEntitiesTool.input.shape.cursor.description ?? '').toMatch(/page/i);
      expect(searchEntitiesTool.input.shape.search_mode.description ?? '').toMatch(/page/i);
    });

    it('names the semantic candidate total in the meta.count description', () => {
      expect(searchEntitiesTool.output.shape.meta.shape.count.description ?? '').toMatch(
        /semantic/i,
      );
    });
  });

  /**
   * A zero-result page on a *continuing* call means the traversal ran past its last page, not
   * that the criteria matched nothing — broadening advice there tells the caller to widen a
   * search that already returned everything it had. (gh #74)
   */
  describe('exhausted pages (gh #74)', () => {
    const renderedText = (blocks: { type: string; text?: string }[] | undefined) =>
      (blocks ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

    /** Terminal cursor page: nonzero count, empty results, null cursor. */
    const terminalCursorPage: SearchResult = {
      meta: { count: 2, per_page: 2, next_cursor: null },
      results: [],
    };

    it('replaces the broadening advice on a cursor continuation, on both surfaces', async () => {
      mockSearch.mockResolvedValue(terminalCursorPage);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'publishers',
        query: 'Elsevier',
        per_page: 2,
        cursor: 'second-page',
      });

      expect(result.isError).toBeFalsy();
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('Pagination exhausted');
      expect(notice).not.toContain('No matches for');
      expect(notice).not.toContain('Try broadening');
      const rendered = renderedText(result.content);
      expect(rendered).toContain('Pagination exhausted');
      expect(rendered).not.toContain('No matches for');
      expect(rendered).not.toContain('Try broadening');
    });

    it('leaves echo, totalCount, and meta.count untouched on the exhausted branch', async () => {
      mockSearch.mockResolvedValue(terminalCursorPage);
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'publishers',
        query: 'Elsevier',
        per_page: 2,
        cursor: 'second-page',
      });

      const output = await searchEntitiesTool.handler(input, ctx);

      expect(output.meta.count).toBe(2);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(2);
      expect(enrichment.echo).toContain('entity_type=publishers');
    });

    it('treats a semantic page past the last candidate as exhausted', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 50, per_page: 3, next_cursor: null },
        results: [],
      });
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'estimating groundwater recharge',
        search_mode: 'semantic',
        per_page: 3,
        page: 18,
      });

      await searchEntitiesTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('Pagination exhausted');
      expect(notice).not.toContain('No matches for');
    });

    it('keeps the broadening advice on semantic page 1', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 0, per_page: 3, next_cursor: null },
        results: [],
      });
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'xyzzy_no_match',
        search_mode: 'semantic',
        per_page: 3,
        page: 1,
      });

      await searchEntitiesTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('No matches for');
      expect(notice).not.toContain('Pagination exhausted');
    });

    it('keeps the broadening advice on a first call with no cursor', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });
      const ctx = createMockContext();
      const input = searchEntitiesTool.input.parse({
        entity_type: 'works',
        query: 'xyzzy_no_match',
      });

      await searchEntitiesTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('No matches for');
      expect(notice).not.toContain('Pagination exhausted');
    });

    it('keeps the broadening advice on a first page opened with cursor "*"', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'xyzzy_no_match',
        cursor: '*',
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      for (const surface of [notice, renderedText(result.content)]) {
        expect(surface).toContain('No matches for');
        expect(surface).not.toContain('Pagination exhausted');
      }
    });

    it('names the exactly-full final page in the meta.next_cursor description (gh #126)', () => {
      const description = searchEntitiesTool.output.shape.meta.shape.next_cursor.description ?? '';
      expect(description).toMatch(/exactly fills `per_page`/);
      expect(description).toMatch(/empty page/);
    });

    it('describes meta.per_page as the requested page size, not the result count', () => {
      const description = searchEntitiesTool.output.shape.meta.shape.per_page.description ?? '';
      expect(description).toMatch(/request/i);
      expect(description).not.toBe('Results on this page.');
    });
  });

  /**
   * A notice is authored Markdown: the framework quotes it into `content[]` and escapes nothing,
   * so the empty-page notices escape the echo they repeat. Both surfaces carry the same string,
   * the caller's text reads back as sent; the `echo` field itself stays raw. (gh #127)
   */
  describe('caller text in notices (gh #127)', () => {
    const query = 'zqxjkvwq [x](https://evil.test) _emph_ <b>tag</b>';
    const filters = {
      'title.search': '<i>a</i> *b* `c` ~d~',
      doi: 'https://doi.org/10.1002/a_b*c~d',
    };
    const sort = '-cited_by_count `x` *y*';
    const seed = '[s](https://evil.test) _t_';
    const filtersEcho =
      '{"title.search":"<i>a</i> *b* `c` ~d~","doi":"https://doi.org/10.1002/a_b*c~d"}';

    it.each([
      [
        'an empty first page',
        { query, filters, sort },
        `No matches for entity_type=works | query="zqxjkvwq [x](https://evil.test) _emph_ <b>tag</b>" | filters=${filtersEcho} | sort="-cited_by_count \`x\` *y*". Try broadening the query, removing filters, or switching search_mode.`,
      ],
      [
        'an exhausted cursor page',
        { query, filters, sort, cursor: 'next-page' },
        `Pagination exhausted for entity_type=works | query="zqxjkvwq [x](https://evil.test) _emph_ <b>tag</b>" | filters=${filtersEcho} | sort="-cited_by_count \`x\` *y*" — the previous page was the last, so this one came back empty. Stop paging rather than broadening the search.`,
      ],
      [
        'an exhausted sample page',
        { query, sample: 10, seed, page: 2 },
        'Pagination exhausted for entity_type=works | query="zqxjkvwq [x](https://evil.test) _emph_ <b>tag</b>" | sample=10 | seed="[s](https://evil.test) _t_" — the previous page was the last, so this one came back empty. Stop paging rather than broadening the search.',
      ],
    ] as const)('reads the echo back as sent on %s', async (_label, extra, expected) => {
      mockSearch.mockResolvedValue({
        meta: { count: 0, per_page: 10, next_cursor: null },
        results: [],
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        select: ['id'],
        ...extra,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { echo: string; notice?: string };
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      const { markdown, quoted } = quotedNotice(text);
      expect(quoted).toBe(structured.notice);
      const markup = ['emphasis', 'strong', 'delete', 'html', 'inlineCode'];
      expect(nodeTypes(markdown).filter((t) => markup.includes(t))).toEqual([]);
      expect(nonAutolinks(markdown)).toEqual([]);
      expect(readMarkdown(markdown)).toBe(expected);
      // The echo field is data, raw on both surfaces: a code span in the trailer.
      expect(expected).toContain(structured.echo);
      expect(readMarkdown(text)).toContain(`Query: ${structured.echo}`);
    });
  });

  /**
   * A blank `cursor` is a form client's first call, not a continuation: the parameter's presence
   * must not turn a genuine zero-match first call into an exhausted walk. (gh #80, gh #199)
   */
  describe('blank cursor (gh #80)', () => {
    it('reads a blank cursor as the first page, whose empty result is no match', async () => {
      const args = { entity_type: 'works', query: 'groundwater recharge', per_page: 2 } as const;
      mockSearch.mockResolvedValue({
        meta: { count: 0, per_page: 2, next_cursor: null },
        results: [],
      });

      const first = await runToolContract(searchEntitiesTool, args);
      const blank = await runToolContract(searchEntitiesTool, { ...args, cursor: '' });
      const later = await runToolContract(searchEntitiesTool, { ...args, cursor: 'IlsxMDBd' });

      expect(blank.structuredContent).toEqual(first.structuredContent);
      expect(blank.content).toEqual(first.content);
      const notice = (result: typeof first) =>
        (result.structuredContent as { notice?: string }).notice;
      expect(notice(blank)).not.toContain('Pagination exhausted');
      expect(notice(later)).toContain('Pagination exhausted');
    });

    it('ignores a blank cursor on an id lookup, which never paginates', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const lookup = { entity_type: 'works', id: 'W2741809807' } as const;

      const plain = await runToolContract(searchEntitiesTool, lookup);
      const blank = await runToolContract(searchEntitiesTool, { ...lookup, cursor: '' });

      expect(plain.isError).toBeFalsy();
      expect(blank.structuredContent).toEqual(plain.structuredContent);
    });
  });

  /**
   * OpenAlex stops a slow search after 5 seconds and answers with what it had found by then. The
   * notices that read such a page, its count, or its end as complete give way to one saying it is
   * partial; notices about the request or one record stay, and a complete page is unchanged.
   * (gh #186)
   */
  describe('timed-out searches (gh #186)', () => {
    const PARTIAL =
      'OpenAlex stopped this query after 5 seconds, so the count and the records are partial: they hold only what it had found by then and can differ on the next call. A null `next_cursor` or a short page is not the end of the matches.';
    const NARROW = 'To let OpenAlex finish, narrow the request with `filters`.';
    const SCOPE =
      'To let OpenAlex finish, search titles and abstracts only, with a `title_and_abstract.search` filter in place of `query`, or narrow the request with `filters`.';
    const SEED = 'A `seed` does not fix a draw that was stopped, so its pages can repeat records.';
    const LINE =
      '**Timed out:** true — OpenAlex stopped this query after 5 seconds, so this answer is partial.';
    const record: EntityRecord = { id: 'https://openalex.org/W1', display_name: 'One' };

    async function search(
      timedOut: boolean,
      args: Record<string, unknown>,
      {
        count = 94,
        next_cursor = null,
        results = [record],
        stoppedSampleRequest,
        ...rerank
      }: {
        count?: number;
        next_cursor?: string | null;
        reranked?: boolean;
        rerank_reason?: string;
        results?: EntityRecord[];
        stoppedSampleRequest?: 'draw' | 'count';
      } = {},
    ) {
      mockSearch.mockResolvedValue({
        meta: { count, per_page: 25, next_cursor, ...rerank, ...(timedOut && { timed_out: true }) },
        results,
        ...(stoppedSampleRequest && { stoppedSampleRequest }),
      });
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        ...args,
      } as never);
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        meta: Record<string, unknown>;
        notice?: string;
      };
      return { meta: structured.meta, notice: structured.notice, text: textOf(result) };
    }

    /** [what the notice reads into the page, input, records, complete notice, partial notice] */
    it.each<[string, Record<string, unknown>, EntityRecord[], string, string]>([
      [
        'no matches',
        { filters: { type: 'article' } },
        [],
        'No matches for entity_type=works | filters={"type":"article"}. Try broadening the query, removing filters, or switching search_mode.',
        `${PARTIAL} ${NARROW}`,
      ],
      [
        'the end of a cursor walk',
        { query: 'housing', cursor: 'c2' },
        [],
        'Pagination exhausted for entity_type=works | query="housing" — the previous page was the last',
        `${PARTIAL} ${SCOPE}`,
      ],
      [
        'the next page of a sample',
        { sample: 200, seed: '7', per_page: 25 },
        [record],
        'This seeded sample draws 94 records, 25 per page; continue with `page: 2` and the same `seed`.',
        `${PARTIAL} ${SEED} ${NARROW}`,
      ],
      [
        'the last page of a sample',
        { sample: 200, seed: '7', per_page: 25, page: 4 },
        [record],
        'This seeded sample draws 94 records, 25 per page; the draw ends on this page.',
        `${PARTIAL} ${SEED} ${NARROW}`,
      ],
      [
        'the size of an unseeded sample',
        { sample: 200, per_page: 25 },
        [record],
        'This sample draws 94 records, more than one page of 25, so only its first page is returned.',
        `${PARTIAL} ${NARROW}`,
      ],
      [
        'the end of a sample, on the empty page past it',
        { sample: 200, seed: '7', per_page: 25, page: 5 },
        [],
        'Pagination exhausted for',
        `${PARTIAL} ${SEED} ${NARROW}`,
      ],
      [
        'the semantic candidate total',
        { query: 'housing', search_mode: 'semantic', per_page: 25 },
        [record],
        '`meta.count` (94) is the number of candidates `page` can reach, not the total number of matching records. Continue with `page: 2` for the rest of the candidates.',
        `${PARTIAL} ${NARROW}`,
      ],
      [
        'the end of the semantic candidates',
        { query: 'housing', search_mode: 'semantic', per_page: 25, page: 4 },
        [record],
        'The candidate set ends on this page.',
        `${PARTIAL} ${NARROW}`,
      ],
    ])('replaces %s', async (_label, args, results, complete, partialNotice) => {
      const whole = await search(false, args, { results });
      expect(whole.notice).toContain(complete);
      expect(whole.meta).not.toHaveProperty('timed_out');
      expect(whole.text).not.toContain('Timed out');

      const partial = await search(true, args, { results });
      expect(partial.notice).toBe(partialNotice);
      expect(partial.meta.timed_out).toBe(true);
      expect(partial.text).toContain(LINE);
      expect(quotedNotice(partial.text).quoted).toBe(partialNotice);
    });

    it('replaces the last sample page OpenAlex serves at a size', async () => {
      const args = { sample: 10_000, seed: '7', per_page: 30, page: 333 };
      const whole = await search(false, args, { count: 50_000 });
      expect(whole.notice).toContain('Records 9,991–10,000 are reachable only at a per_page');
      const partial = await search(true, args, { count: 50_000 });
      expect(partial.notice).toBe(`${PARTIAL} ${SEED} ${NARROW}`);
    });

    it.each([
      [
        'draw' as const,
        `OpenAlex stopped this sample's draw after 5 seconds, so its records are partial: they come only from the matches it had found by then and can differ on the next call. The count is complete. ${SEED} ${NARROW}`,
      ],
      [
        'count' as const,
        `OpenAlex stopped counting the matches after 5 seconds, so the count is partial and can differ on the next call. The sample itself was drawn from every match. ${NARROW}`,
      ],
    ])('says so when only the %s of a sample was stopped', async (stopped, expected) => {
      const { meta, notice } = await search(
        true,
        { sample: 200, seed: '7', per_page: 25 },
        { stoppedSampleRequest: stopped },
      );
      expect(notice).toBe(expected);
      expect(meta.timed_out).toBe(true);
    });

    it('returns next_cursor as OpenAlex sent it, with the notice on a page that has records', async () => {
      const args = { query: 'hous*', search_mode: 'exact' };
      const whole = await search(false, args, { next_cursor: 'c2' });
      expect(whole.meta).toEqual({ count: 94, per_page: 25, next_cursor: 'c2' });
      expect(whole.notice).toBeUndefined();

      const partial = await search(true, args, { next_cursor: 'c2' });
      expect(partial.meta).toEqual({
        count: 94,
        per_page: 25,
        next_cursor: 'c2',
        timed_out: true,
      });
      expect(partial.text).toContain(
        `**94 result(s) — 25 per page** — next cursor: \`c2\`\n\n${LINE}`,
      );
      expect(partial.notice).toBe(
        `${PARTIAL} To let OpenAlex finish, use fewer wildcards, or search titles and abstracts only, with a \`title_and_abstract.search.exact\` filter in place of \`query\`; a heavy search can need both.`,
      );
    });

    it('keeps the notices about the request and one record', async () => {
      const { notice = '' } = await search(
        true,
        {
          query: 'housing',
          filters: 'is_oa:true',
          per_page: 500,
          rerank: true,
          select: ['authorships.author'],
        },
        {
          reranked: false,
          rerank_reason: 'past_window',
          results: [workWithAuthorships(1, 100)],
        },
      );
      const kept = [
        'per_page 500 exceeds the maximum of 100; using per_page 100.',
        'authorships.author',
        'Converted native filter string to a filters record object.',
        'OpenAlex did not rerank this page (`past_window`)',
        PARTIAL,
        '1 record(s) carry exactly 100 authorships or author_list entries',
      ].map((sentence) => notice.indexOf(sentence));
      expect(kept).not.toContain(-1);
      expect(kept).toEqual(kept.toSorted((a, b) => a - b));
    });
  });

  /**
   * OpenAlex answers a merged-away ID with the record it was merged into. A list page names each
   * one in `meta.merged_ids`, carried on both surfaces with no notice; an `id` lookup says
   * nothing, so the notice names both IDs. (gh #155)
   */
  describe('merged IDs (gh #155)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const PAIR = {
      id: 'https://openalex.org/W4298487478',
      merge_into_id: 'https://openalex.org/W83951533',
    };
    const survivor = { id: 'https://openalex.org/W83951533', display_name: 'Survivor' };
    const other = { id: 'https://openalex.org/W2905407753', display_name: 'Other' };
    const BATCH = { openalex: 'W4298487478|W2905407753' };
    const NOTICE = 'W4298487478 was merged into W83951533; the record below is W83951533.';

    /** Route `mockSearch` to the real service; `fetch` answers the listed paths, 404 otherwise. */
    async function useRealService(routes: Record<string, unknown>) {
      vi.stubGlobal(
        'fetch',
        vi.fn((input: unknown) => {
          const url = new URL(String(input));
          const body = routes[url.pathname];
          return Promise.resolve(
            body === undefined
              ? new Response(
                  JSON.stringify({ error: 'Not Found', message: `${url.pathname} not found` }),
                  { status: 404 },
                )
              : new Response(JSON.stringify(body), { status: 200 }),
          );
        }),
      );
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
    }

    it('keeps a list page without merged IDs byte-identical on both surfaces', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 2, per_page: 25, next_cursor: null },
        results: [survivor, other],
      });
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { openalex: 'W83951533|W2905407753' },
        select: ['id'],
      });
      const echo = 'entity_type=works | filters={"openalex":"W83951533|W2905407753"}';
      expect(result.structuredContent).toEqual({
        meta: { count: 2, per_page: 25, next_cursor: null },
        results: [survivor, other],
        echo,
        totalCount: 2,
      });
      expect(textOf(result)).toBe(
        [
          '**2 result(s) — 25 per page**',
          '',
          '### Survivor',
          '**ID:** https://openalex.org/W83951533',
          '',
          '### Other',
          '**ID:** https://openalex.org/W2905407753',
          '',
          '',
          `**Query:** \`${echo}\``,
          '**Total:** 2',
        ].join('\n'),
      );
    });

    it('carries a list page’s merged_ids on both surfaces, with no notice', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 2, per_page: 25, next_cursor: null, merged_ids: [PAIR] },
        results: [survivor, other],
      });
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: BATCH,
        select: ['id'],
      });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.meta).toEqual({
        count: 2,
        per_page: 25,
        next_cursor: null,
        merged_ids: [PAIR],
      });
      expect(structured).not.toHaveProperty('notice');
      expect(textOf(result)).toContain(
        '**2 result(s) — 25 per page**\n\n**Merged IDs:** https://openalex.org/W4298487478 merged into https://openalex.org/W83951533\n\n### Survivor',
      );
    });

    it('carries the pair an openalex batch draws through the real service', async () => {
      await useRealService({
        '/works': {
          meta: { count: 2, per_page: 25, groups_count: null, merged_ids: [PAIR] },
          results: [survivor, other],
        },
      });
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: BATCH,
        select: ['id'],
      });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { meta: unknown }).meta).toEqual({
        count: 2,
        per_page: 25,
        next_cursor: null,
        merged_ids: [PAIR],
      });
      expect(textOf(result)).toContain(
        '**Merged IDs:** https://openalex.org/W4298487478 merged into https://openalex.org/W83951533',
      );
    });

    it.each([
      ['works', 'W4298487478', survivor.id, NOTICE],
      [
        'authors',
        'A5107411446',
        'https://openalex.org/A5107863564',
        'A5107411446 was merged into A5107863564; the record below is A5107863564.',
      ],
      ['works', 'https://openalex.org/works/w4298487478', survivor.id, NOTICE],
    ] as const)(
      'notices an id lookup of %s %s answered by the record it was merged into',
      async (entityType, id, returned, notice) => {
        mockSearch.mockResolvedValue({
          meta: { count: 1, per_page: 1, next_cursor: null },
          results: [{ id: returned, display_name: 'Survivor' }],
        });
        const result = await runToolContract(searchEntitiesTool, { entity_type: entityType, id });
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as { meta: unknown; notice?: string };
        expect(structured.notice).toBe(notice);
        expect(structured.meta).toEqual({ count: 1, per_page: 1, next_cursor: null });
        expect(textOf(result)).toContain(`> ${notice}`);
      },
    );

    it('notices a merged id through the real service, the lookup unbilled and unchanged', async () => {
      await useRealService({ '/works/W4298487478': survivor });
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W4298487478',
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ results: [survivor], notice: NOTICE });
      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the same ID in lower case', 'works', 'w2741809807', 'https://openalex.org/W2741809807'],
      [
        'the same ID as a record-page URL',
        'works',
        'https://openalex.org/works/W2741809807',
        'https://openalex.org/W2741809807',
      ],
      ['a DOI', 'works', '10.1038/nature12373', 'https://openalex.org/W2741809807'],
      ['a legacy venue ID', 'sources', 'V137773608', 'https://openalex.org/S137773608'],
      ['a keyword slug', 'keywords', 'A1', 'https://openalex.org/keywords/a1'],
    ] as const)('adds no notice for %s', async (_label, entityType, id, returned) => {
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [{ id: returned, display_name: 'Record' }],
      });
      const result = await runToolContract(searchEntitiesTool, { entity_type: entityType, id });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(textOf(result)).not.toContain('merged');
    });

    it('still fails a never-existed id as entity_not_found', async () => {
      await useRealService({});
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W9999999999',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'entity_not_found' } },
      });
    });
  });

  describe('format', () => {
    const text = (result: SearchResult) => {
      const blocks = searchEntitiesTool.format?.(result) ?? [];
      expect(blocks[0]).toHaveProperty('type', 'text');
      return (blocks[0] as { type: 'text'; text: string }).text;
    };

    it('renders a count header and per-result sections', () => {
      const output = text(sampleResult);
      expect(output).toContain('**2 result(s) — 25 per page**');
      expect(output).toContain('### Paper Alpha');
      expect(output).toContain('### Paper Beta');
      expect(output).toContain('**ID:** W001');
      expect(output).toContain('**ID:** W002');
    });

    it('renders scalar fields with humanized labels', () => {
      const output = text({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [
          {
            id: 'W001',
            display_name: 'Paper Alpha',
            publication_year: 2023,
            cited_by_count: 1234,
            is_retracted: false,
          },
        ],
      });
      expect(output).toContain('**Publication Year:** 2023');
      expect(output).toContain('**Cited By Count:** 1234');
      expect(output).toContain('**Is Retracted:** false');
    });

    it('joins arrays of scalars and renders arrays of objects with one item per line', () => {
      const output = text({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [
          {
            id: 'W001',
            display_name: 'Paper Alpha',
            country_codes: ['us', 'gb'],
            authorships: [
              { author: { display_name: 'Alice', orcid: '0000-0001' } },
              { author: { display_name: 'Bob', orcid: null } },
            ],
          },
        ],
      });
      expect(output).toContain('**Country Codes:** us, gb');
      expect(output).toContain(
        '**Authorships:**\n- [0] author.display_name: Alice, author.orcid: 0000-0001',
      );
      expect(output).toContain('- [1] author.display_name: Bob, author.orcid: —');
    });

    it('flattens nested objects to dot-notation key:value pairs', () => {
      const output = text({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [
          {
            id: 'W001',
            display_name: 'Paper Alpha',
            ids: { openalex: 'https://openalex.org/W001', pmid: '12345678' },
            primary_topic: {
              id: 'T1',
              display_name: 'Climate',
              subfield: { id: 'S1', display_name: 'Atm Sci' },
            },
          },
        ],
      });
      expect(output).toContain('**Ids:** openalex: https://openalex.org/W001, pmid: 12345678');
      expect(output).toContain(
        '**Primary Topic:** id: T1, display_name: Climate, subfield.id: S1, subfield.display_name: Atm Sci',
      );
    });

    it('surfaces next_cursor in the header when present', () => {
      const output = text({
        meta: {
          count: 100,
          per_page: 25,
          next_cursor: 'next123',
        },
        results: [{ id: 'W001', display_name: 'Paper' }],
      });
      expect(output).toContain('next cursor: `next123`');
    });

    it('renders empty responses with just the count header', () => {
      const output = text({
        meta: {
          count: 0,
          per_page: 25,
          next_cursor: null,
        },
        results: [],
      });
      expect(output).toContain('**0 result(s) — 25 per page**');
    });
  });

  /**
   * Characterization: a page with nothing to disclose comes back as its records alone — same
   * records, same text — and never carries the `omitted` or `over_budget` fields the removed
   * response budget once added. (gh #72, #73, #131)
   */
  describe('pages with nothing to disclose', () => {
    const DISCLOSURE_KEYS = ['omitted', 'windows', 'over_budget'];

    function expectNoDisclosure(structured: unknown) {
      for (const key of DISCLOSURE_KEYS) expect(structured).not.toHaveProperty(key);
    }

    it('returns a 25-record default works page byte-for-byte as rendered today', async () => {
      const page: SearchResult = {
        meta: { count: 500, per_page: 25, next_cursor: 'cursor-2' },
        results: Array.from({ length: 25 }, (_, n) => defaultWork(n)),
      };
      mockSearch.mockResolvedValue(page);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { 'title.search': 'proton collisions' },
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.results).toEqual(page.results);
      expect(structured.notice).toBeUndefined();
      expectNoDisclosure(structured);
      const expected = [
        '**500 result(s) — 25 per page** — next cursor: `cursor-2`',
        ...page.results.flatMap((record) => renderEntityRecord(record)),
      ].join('\n');
      expect(result.content[0]).toEqual({ type: 'text', text: expected });
    });

    it('returns a list record with 99 authorships whole and unflagged', async () => {
      const record = workWithAuthorships(1, 99, slimAuthorship);
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 25, next_cursor: null },
        results: [record],
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { openalex: 'W3000000001' },
        select: ['authorships'],
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.results).toEqual([record]);
      expect(structured.notice).toBeUndefined();
      expectNoDisclosure(structured);
    });

    it('returns an id lookup with a 50-element array whole', async () => {
      const record = workWithAuthorships(2, 50);
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [record],
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W3000000002',
        select: ['authorships'],
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.results).toEqual([record]);
      expectNoDisclosure(structured);
      const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
      expect(text).toContain('- [49] author_position: middle');
    });
  });

  /**
   * Whole pages and arrays (gh #131), the 100-authorship cap disclosure (gh #73), and the
   * count-based `slice`. The ceiling and the window mechanics are tabled once in
   * `record-page.test.ts`; these prove the tool's wiring through `runToolContract`, with the
   * service fake writing the `budget` enrichment the real service writes.
   */
  describe('record pages (gh #73, #131)', () => {
    /** A budget reading with long float tails, so the trailer is as wide as it realistically gets. */
    const SPEND = {
      costUsd: 0.30000000000000004,
      remainingUsd: 12345.678901234567,
      resetsInSeconds: 86399.99999999999,
      prepaidRemainingUsd: 98765.43210987654,
    };
    const bare = (id: string) => id.replace('https://openalex.org/', '');
    const textOf = (result: { content: { type: string; text?: string }[] }) =>
      result.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

    type Structured = {
      meta: { count: number; per_page: number; next_cursor: string | null };
      results: EntityRecord[];
      notice?: string;
      windows?: {
        id: string;
        field: string;
        offset: number;
        shown: number;
        total: number;
        possibly_capped: boolean;
        next: { tool: string; arguments: Record<string, unknown> } | null;
      }[];
    };

    /** Both surfaces past the 64,000 bytes the removed budget held them to. */
    function expectPast64k(result: {
      structuredContent?: unknown;
      content: { type: string; text?: string }[];
    }) {
      expect(utf8Bytes(JSON.stringify(result.structuredContent))).toBeGreaterThan(64_000);
      expect(contentTextBytes(result.content)).toBeGreaterThan(64_000);
    }

    /**
     * Fake service: answers an ID filter — `openalex`, or `id` for keywords — with exactly those
     * records, in reverse page order as OpenAlex returns an ID set in its own order; an `id`
     * lookup with the record projected to `select`; and anything else with the first `per_page`
     * records plus a next cursor. Writes the budget enrichment the way the real service does.
     */
    function serve(records: EntityRecord[], nextCursor: string | null = 'cursor-2') {
      mockSearch.mockImplementation(async (...args: unknown[]) => {
        const [params, ctx] = args as [SearchParams, Context];
        ctx.enrich({ budget: SPEND });
        if (params.id) {
          const record = records.find((r) => bare(r.id) === params.id);
          if (!record) throw notFound(`No entity ${params.id}`, { reason: 'entity_not_found' });
          if (params.select?.includes('*')) {
            return { meta: { count: 1, per_page: 1, next_cursor: null }, results: [record] };
          }
          const projected: EntityRecord = { id: record.id, display_name: record.display_name };
          for (const field of params.select ?? []) {
            const key = field === 'authors' ? 'authorships' : field;
            if (key in record) projected[key] = record[key];
          }
          return { meta: { count: 1, per_page: 1, next_cursor: null }, results: [projected] };
        }
        const wanted = (params.filters?.openalex ?? params.filters?.id)?.split('|');
        const perPage = params.perPage ?? 25;
        const results = wanted
          ? records.filter((r) => wanted.includes(bare(r.id)) || wanted.includes(r.id)).reverse()
          : records.slice(0, perPage);
        return {
          meta: {
            count: records.length,
            per_page: perPage,
            next_cursor: wanted ? null : nextCursor,
          },
          results,
        };
      });
    }

    it('returns all 2,932 authorships of an id lookup on both surfaces', async () => {
      const record = workWithAuthorships(1_858_542_512, 2932);
      serve([record]);
      const id = bare(record.id);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id,
        select: ['authorships'],
      });

      expect(result.isError).toBeFalsy();
      expectPast64k(result);
      const structured = result.structuredContent as Structured;
      expect(structured.results[0]?.authorships).toEqual(record.authorships);
      expect(structured).not.toHaveProperty('windows');
      expect(structured.notice).toBeUndefined();
      const text = textOf(result);
      expect(text).toContain('- [2931] author_position');
      expect(text).not.toContain('windowed');
    });

    it('returns every record of a page past 64,000 bytes and continues it by cursor', async () => {
      const records = Array.from({ length: 25 }, (_, n) => workWithAuthorships(n, 8));
      serve(records);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { 'title.search': 'collaboration' },
        select: ['authorships'],
      });

      expect(result.isError).toBeFalsy();
      expectPast64k(result);
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual(records);
      expect(structured.meta).toEqual({ count: 25, per_page: 25, next_cursor: 'cursor-2' });
      expect(structured).not.toHaveProperty('omitted');
      expect(structured).not.toHaveProperty('windows');
      expect(structured.notice).toBeUndefined();
      expect(textOf(result)).toContain('next cursor: `cursor-2`');
    });

    it('declares response_too_large as a handler-local ValidationError', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'response_too_large');
      expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(entry).not.toHaveProperty('thrownBy');
      expect(entry?.when).toContain('8,000,000 bytes');
    });

    it('returns a 2,932-author first list record whole beside the rest', async () => {
      const records = [
        workWithAuthorships(1, 2932),
        workWithAuthorships(2, 3),
        workWithAuthorships(3, 3),
      ];
      serve(records);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { 'title.search': 'collaboration' },
        select: ['authorships'],
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual(records);
      expect(structured).not.toHaveProperty('windows');
    });

    it('returns a record with a 72,000-byte abstract and every array whole, on both surfaces', async () => {
      const record: EntityRecord = {
        id: 'https://openalex.org/W77',
        display_name: 'A long abstract',
        abstract: 'lorem ipsum '.repeat(6000),
        authorships: authorships(3),
        referenced_works: ['https://openalex.org/W1', 'https://openalex.org/W2'],
        topics: [],
      };
      serve([record]);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W77',
        select: ['*'],
      });

      expect(result.isError).toBeFalsy();
      expectPast64k(result);
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual([record]);
      expect(structured).not.toHaveProperty('over_budget');
      expect(structured).not.toHaveProperty('windows');
      const text = textOf(result);
      expect(text).toContain('- [2] author_position: middle');
      expect(text).toContain(
        '**Referenced Works:** https://openalex.org/W1, https://openalex.org/W2',
      );
      expect(text).toContain('**Topics:** (empty)');
      expect(text).not.toMatch(/over budget|windowed/i);
    });

    it('returns a capped list record with long arrays whole, windowing only the cap', async () => {
      const big = (i: number) => ({
        ...authorship(i),
        raw_affiliation_strings: ['Laboratory for Particle Physics, CERN, Geneva '.repeat(6)],
      });
      const first: EntityRecord = {
        ...workWithAuthorships(1, 100, big),
        locations: Array.from({ length: 82 }, (_, i) => big(1_000 + i)),
      };
      const records = [first, workWithAuthorships(2, 3), workWithAuthorships(3, 3)];
      serve(records);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { 'title.search': 'collaboration' },
        per_page: 3,
        select: ['*'],
      });

      expect(result.isError).toBeFalsy();
      expectPast64k(result);
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual(records);
      expect(structured.windows).toEqual([
        expect.objectContaining({ field: 'authorships', shown: 100, total: 100 }),
      ]);
      const text = textOf(result);
      expect(text).toContain('- [99] author_position');
      expect(text).toContain('- [81] author_position');
      expect(text).not.toContain('windowed');
    });

    it('returns a keywords page past 64,000 bytes whole', async () => {
      const keywords: EntityRecord[] = Array.from({ length: 10 }, (_, n) => ({
        id: `https://openalex.org/keywords/keyword-${n}`,
        display_name: `Keyword ${n}`,
        description: 'x'.repeat(12_000),
      }));
      serve(keywords, null);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'keywords',
        query: 'keyword',
        per_page: 10,
      });

      expect(result.isError).toBeFalsy();
      expectPast64k(result);
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual(keywords);
      expect(structured).not.toHaveProperty('omitted');
    });

    it('keeps a sparse record — null title, no arrays — undisclosed', async () => {
      const records: EntityRecord[] = [{ id: 'https://openalex.org/W5', display_name: null }];
      serve(records, null);

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        filters: { openalex: 'W5' },
      });

      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual(records);
      expect(structured).not.toHaveProperty('omitted');
      expect(structured).not.toHaveProperty('windows');
    });

    describe('possibly-capped authorships (gh #73)', () => {
      it('flags a list record with exactly 100 authorships on both surfaces', async () => {
        const capped = workWithAuthorships(1, 100, slimAuthorship);
        const complete = workWithAuthorships(2, 99, slimAuthorship);
        serve([capped, complete], null);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          filters: { 'title.search': 'collaboration' },
          select: ['authorships'],
        });

        const structured = result.structuredContent as Structured;
        expect(structured.results).toEqual([capped, complete]);
        expect(structured.windows).toEqual([
          {
            id: bare(capped.id),
            field: 'authorships',
            offset: 0,
            shown: 100,
            total: 100,
            possibly_capped: true,
            next: {
              tool: 'openalex_search_entities',
              arguments: {
                entity_type: 'works',
                id: bare(capped.id),
                slice: { field: 'authorships', offset: 100 },
              },
            },
          },
        ]);
        expect(structured.notice).toMatch(/100 authorships/);
        const text = textOf(result);
        expect(text).toMatch(/possibly capped/i);
        expect(text).toContain(
          `"id":"${bare(capped.id)}","slice":{"field":"authorships","offset":100}`,
        );
        expect(text).not.toContain(`"id":"${bare(complete.id)}"`);
      });

      it('never flags an id lookup with exactly 100 authorships', async () => {
        const record = workWithAuthorships(1, 100, slimAuthorship);
        serve([record]);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: bare(record.id),
          select: ['authorships'],
        });

        const structured = result.structuredContent as Structured;
        expect(structured).not.toHaveProperty('windows');
        expect(structured.notice).toBeUndefined();
      });
    });

    describe('slice', () => {
      const record = workWithAuthorships(1_858_542_512, 2932);
      const id = bare(record.id);

      it('returns 50 elements by default, continuing with the same limit', async () => {
        serve([record]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'authorships', offset: 100 },
        });
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as Structured;
        expect(structured.results[0]?.authorships).toEqual(
          (record.authorships as unknown[]).slice(100, 150),
        );
        expect(structured.windows?.[0]).toMatchObject({
          offset: 100,
          shown: 50,
          next: { arguments: { slice: { field: 'authorships', offset: 150, limit: 50 } } },
        });
        const text = textOf(result);
        expect(text).toContain('- [149] author_position');
        expect(text).toContain('"slice":{"field":"authorships","offset":150,"limit":50}');
        expect(mockSearch).toHaveBeenCalledWith(
          expect.objectContaining({ id, select: ['authorships'] }),
          expect.anything(),
        );
      });

      it('clamps slice.limit 6000 to 5,000 with a notice on both surfaces', async () => {
        const long = workWithAuthorships(2, 5000, slimAuthorship);
        serve([long]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: bare(long.id),
          slice: { field: 'authorships', offset: 0, limit: 6000 },
        });
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as Structured;
        expect(structured.results[0]?.authorships).toHaveLength(5000);
        expect(structured.windows?.[0]).toMatchObject({ shown: 5000, total: 5000, next: null });
        const notice = 'slice.limit 6000 exceeds the maximum of 5000; using slice.limit 5000.';
        expect(structured.notice).toContain(notice);
        expect(textOf(result)).toContain(notice);
        expect(clampMetrics.add).toHaveBeenCalledExactlyOnceWith(1, {
          'mcp.tool.name': 'openalex_search_entities',
          'openalex.count_input.name': 'slice.limit',
          'openalex.count_input.maximum': 5000,
        });
      });

      it.each([0, -1, 1.5])('rejects slice.limit %s at the schema layer', async (limit) => {
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'authorships', offset: 0, limit },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
      });

      it('returns only id, display_name, and the sliced field', async () => {
        serve([{ ...record, doi: 'https://doi.org/10.1/x', cited_by_count: 5 }]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'authorships', offset: 2900 },
        });
        const structured = result.structuredContent as Structured;
        expect(Object.keys(structured.results[0] ?? {}).sort()).toEqual(
          ['authorships', 'display_name', 'id'].sort(),
        );
        expect(structured.windows?.[0]).toMatchObject({ offset: 2900, shown: 32, next: null });
      });

      it('resolves the works `authors` alias to authorships', async () => {
        serve([record]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'authors', offset: 0 },
        });
        expect((result.structuredContent as Structured).windows?.[0]?.field).toBe('authorships');
      });

      it.each([
        ['at the end', 2932],
        ['past the end', 5000],
      ])('returns an empty, final window for an offset %s', async (_label, offset) => {
        serve([record]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'authorships', offset },
        });
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as Structured;
        expect(structured.results[0]?.authorships).toEqual([]);
        expect(structured.windows?.[0]).toMatchObject({
          offset,
          shown: 0,
          total: 2932,
          next: null,
        });
        if (offset > 2932) expect(structured.notice).toMatch(/past the end/);
      });

      it('rejects slice without id with a typed error and recovery', async () => {
        serve([record]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          filters: { openalex: id },
          slice: { field: 'authorships', offset: 0 },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'slice_without_id', recovery: { hint: expect.stringMatching(/id/) } },
          },
        });
        expect(mockSearch).not.toHaveBeenCalled();
      });

      it('rejects a slice field that is not an array on the record', async () => {
        serve([{ ...record, doi: 'https://doi.org/10.1/x' }]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'doi', offset: 0 },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'slice_field_not_array',
              recovery: { hint: expect.stringMatching(/array/) },
            },
          },
        });
        expect(textOf(result)).toContain('slice_field_not_array');
      });

      it('rejects a `*` slice field before fetching the record', async () => {
        serve([record]);
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: '*', offset: 0 },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'slice_field_not_array',
              recovery: { hint: expect.stringMatching(/array/) },
            },
          },
        });
        expect(textOf(result)).toContain('slice_field_not_array');
        expect(mockSearch).not.toHaveBeenCalled();
      });

      it('returns 70,000-byte elements whole, as many as the limit asks', async () => {
        const huge = { note: 'x'.repeat(70_000) };
        const oversized: EntityRecord = {
          id: 'https://openalex.org/W6',
          display_name: 'Huge elements',
          authorships: [huge, huge, huge],
        };
        serve([oversized]);

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W6',
          slice: { field: 'authorships', offset: 0, limit: 2 },
        });

        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as Structured;
        expect(structured).not.toHaveProperty('over_budget');
        expect(structured.results[0]?.authorships).toEqual([huge, huge]);
        expect(structured.windows?.[0]).toMatchObject({ offset: 0, shown: 2, total: 3 });
        expect(structured.notice).toBeUndefined();
        expect(textOf(result)).toContain('"slice":{"field":"authorships","offset":2,"limit":2}');
      });

      it('rejects a negative offset at the schema layer', async () => {
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id,
          slice: { field: 'authorships', offset: -1 },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
      });

      it('declares both slice reasons as handler-local ValidationErrors', () => {
        for (const reason of ['slice_without_id', 'slice_field_not_array']) {
          const entry = searchEntitiesTool.errors?.find((e) => e.reason === reason);
          expect(entry, `${reason} missing from the contract`).toBeDefined();
          expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
          expect(entry).not.toHaveProperty('thrownBy');
        }
      });
    });
  });

  /**
   * `select` widening, comma splitting, and string input, run against the real service and an
   * upstream fake that projects each record to the `select` it receives, as OpenAlex does. The
   * mechanism is tabled at its own seams (the service and `select-input`); these prove the
   * wiring: what reaches the wire, both response surfaces, the notice, the log, and the counter.
   */
  describe('select widening and comma-joined names through the real service (gh #135)', () => {
    type Structured = {
      results: EntityRecord[];
      notice?: string;
      windows?: { field: string; possibly_capped: boolean; next: unknown }[];
    };

    const work: EntityRecord = {
      id: 'https://openalex.org/W2626778328',
      display_name: 'Attention Is All You Need',
      doi: 'https://doi.org/10.65215/2q58a426',
      title: 'Attention Is All You Need',
      publication_year: 2017,
      open_access: {
        is_oa: true,
        oa_status: 'green',
        oa_url: 'https://arxiv.org/pdf/1706.03762',
        any_repository_has_fulltext: true,
      },
      primary_location: { source: { display_name: 'arXiv (Cornell University)' } },
      abstract_inverted_index: { Dominant: [0], models: [1] },
      authorships: authorships(8, slimAuthorship),
    };
    const hundredAuthors: EntityRecord = {
      ...workWithAuthorships(7, 100, slimAuthorship),
      abstract_inverted_index: null,
    };

    /** Serve `work` by ID and the list as `[work, hundredAuthors]`, each projected to `select`. */
    async function useRealService() {
      const project = (record: EntityRecord, select: string | null) =>
        select === null
          ? record
          : (Object.fromEntries(
              Object.entries(record).filter(([key]) => select.split(',').includes(key)),
            ) as EntityRecord);
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        const select = url.searchParams.get('select');
        const body =
          url.pathname === '/works/W2626778328'
            ? project(work, select)
            : url.pathname === '/works'
              ? {
                  meta: { count: 2, per_page: 25, next_cursor: null },
                  results: [work, hundredAuthors].map((record) => project(record, select)),
                }
              : undefined;
        return body === undefined
          ? Promise.reject(new Error(`unmocked fetch: ${url.href}`))
          : Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      });
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
      return fetchMock;
    }
    const sentSelect = (fetchMock: ReturnType<typeof vi.fn>) =>
      new URL(String(fetchMock.mock.calls.at(-1)?.[0])).searchParams.get('select');

    beforeEach(() => {
      Object.assign(mockConfig, { selectStringInput: true });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      Object.assign(mockConfig, { selectStringInput: undefined });
    });

    it.each(['is_oa', 'oa_status', 'oa_url', 'any_repository_has_fulltext'])(
      'returns open_access for an id lookup selecting %s, with the widening on both surfaces',
      async (leaf) => {
        const fetchMock = await useRealService();
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W2626778328',
          select: [leaf],
        });
        expect(result.isError).toBeFalsy();
        expect(sentSelect(fetchMock)).toBe('id,display_name,open_access');
        const structured = result.structuredContent as Structured;
        expect(structured.results).toEqual([
          { id: work.id, display_name: work.display_name, open_access: work.open_access },
        ]);
        expect(structured.notice).toBe(
          `\`select\` projects top-level fields only, so each nested name returned the field holding it: \`${leaf}\` → \`open_access\`.`,
        );
        const text = readMarkdown(textOf(result));
        expect(text).toContain(`${leaf} → open_access`);
        expect(text).toContain('https://arxiv.org/pdf/1706.03762');
      },
    );

    it('returns primary_location for a dotted name inside it', async () => {
      const fetchMock = await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W2626778328',
        select: ['primary_location.source.display_name'],
      });
      expect(sentSelect(fetchMock)).toBe('id,display_name,primary_location');
      const structured = result.structuredContent as Structured;
      expect(structured.results[0]?.primary_location).toEqual(work.primary_location);
      expect(structured.notice).toContain(
        '`primary_location.source.display_name` → `primary_location`',
      );
      expect(textOf(result)).toContain('arXiv (Cornell University)');
    });

    it('sends authorships once for ["authorships", "authorships.author"] and points at author_list', async () => {
      const fetchMock = await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W2626778328',
        select: ['authorships', 'authorships.author'],
      });
      expect(sentSelect(fetchMock)).toBe('id,display_name,authorships');
      const structured = result.structuredContent as Structured;
      expect(structured.results[0]?.authorships).toEqual(work.authorships);
      expect(structured.notice).toContain('`authorships.author` → `authorships`');
      expect(structured.notice).toContain('select `author_list`');
    });

    it('keeps authorships beside author_list for ["author_list", "authorships.author"]', async () => {
      await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W2626778328',
        select: ['author_list', 'authorships.author'],
      });
      const [record] = (result.structuredContent as Structured).results;
      expect(record?.authorships).toEqual(work.authorships);
      expect(record?.author_list).toHaveLength(8);
    });

    /** A widened authorships is the field ["authorships"] returns, so the list cap applies alike. */
    it('windows a 100-authorship list record under ["authorships.author"] as under ["authorships"]', async () => {
      await useRealService();
      const run = (select: string[]) =>
        runToolContract(searchEntitiesTool, { entity_type: 'works', select });
      const widened = (await run(['authorships.author'])).structuredContent as Structured;
      const named = (await run(['authorships'])).structuredContent as Structured;
      expect(named.windows).toEqual([
        expect.objectContaining({
          field: 'authorships',
          possibly_capped: true,
          next: expect.objectContaining({
            arguments: expect.objectContaining({
              slice: { field: 'authorships', offset: 100 },
            }),
          }),
        }),
      ]);
      expect(widened.windows).toEqual(named.windows);
      expect(widened.notice).toContain('exactly 100');
      expect(widened.notice).toContain('`authorships.author` → `authorships`');
    });

    it('pages authorships for slice.field "authorships.author", with the widening in the notice', async () => {
      const fetchMock = await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W2626778328',
        slice: { field: 'authorships.author', limit: 2 },
      });
      expect(result.isError).toBeFalsy();
      expect(sentSelect(fetchMock)).toBe('id,display_name,authorships');
      const structured = result.structuredContent as Structured;
      expect(structured.results[0]?.authorships).toEqual(authorships(2, slimAuthorship));
      expect(structured.windows?.[0]).toMatchObject({
        field: 'authorships',
        next: { arguments: { slice: { field: 'authorships', offset: 2, limit: 2 } } },
      });
      expect(structured.notice).toContain('`authorships.author` → `authorships`');
    });

    it('returns doi and the reconstructed abstract for ["doi,abstract"], naming the split', async () => {
      const fetchMock = await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W2626778328',
        select: ['doi,abstract'],
      });
      expect(sentSelect(fetchMock)).toBe('id,display_name,doi,abstract_inverted_index');
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual([
        {
          id: work.id,
          display_name: work.display_name,
          doi: work.doi,
          abstract: 'Dominant models',
        },
      ]);
      expect(structured.notice).toBe(
        'Split comma-joined `select` entries into field names: `doi,abstract` → `doi`, `abstract`.',
      );
      expect(conversionMetrics.add).not.toHaveBeenCalled();
    });

    it('returns abstract on every record of a page, null where OpenAlex has none (gh #171)', async () => {
      await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        select: ['abstract'],
      });
      expect((result.structuredContent as Structured).results).toEqual([
        {
          id: 'https://openalex.org/W2626778328',
          display_name: 'Attention Is All You Need',
          abstract: 'Dominant models',
        },
        {
          id: 'https://openalex.org/W3000000007',
          display_name: 'Collaboration paper 7',
          abstract: null,
        },
      ]);
      const text = textOf(result);
      expect(text).toContain('**Abstract:** Dominant models');
      expect(text).toContain('**Abstract:** —');
      expect(text).not.toMatch(/inverted/i);
    });

    it.each([
      ['id,title,publication_year', 'id,display_name,title,publication_year'],
      [' doi , title ', 'id,display_name,doi,title'],
      ['doi,,title', 'id,display_name,doi,title'],
      ['doi,title,', 'id,display_name,doi,title'],
      [',doi', 'id,display_name,doi'],
    ])(
      'accepts the select string %j with a split notice and one counted conversion',
      async (select, sent) => {
        const fetchMock = await useRealService();
        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W2626778328',
          select,
        });
        expect(result.isError).toBeFalsy();
        expect(sentSelect(fetchMock)).toBe(sent);
        expect((result.structuredContent as Structured).notice).toContain(
          'Split comma-joined `select` entries',
        );
        expect(conversionMetrics.add).toHaveBeenCalledExactlyOnceWith(1, {
          'mcp.tool.name': 'openalex_search_entities',
        });
      },
    );

    it('logs a converted select string once, and a select array not at all', async () => {
      await useRealService();
      for (const [select, logged] of [
        ['doi,title', 1],
        [['doi,title'], 0],
        ['doi', 0],
      ] as const) {
        const ctx = createMockContext();
        const log = vi.spyOn(ctx.log, 'info');
        await searchEntitiesTool.handler(
          searchEntitiesTool.input.parse({ entity_type: 'works', id: 'W2626778328', select }),
          ctx,
        );
        expect(log.mock.calls.filter(([message]) => message === 'Converted select string')).toEqual(
          Array.from({ length: logged }, () => [
            'Converted select string',
            { tool: 'openalex_search_entities' },
          ]),
        );
      }
    });

    it.each([',', ' ', ' , '])(
      'rejects the select string %j, which names no field',
      async (select) => {
        const fetchMock = await useRealService();
        const result = await runToolContract(searchEntitiesTool, { entity_type: 'works', select });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each([true, undefined])(
      'keeps "doi" and \'["doi","title"]\' as before, silent and uncounted, with the switch %s',
      async (enabled) => {
        Object.assign(mockConfig, { selectStringInput: enabled });
        const fetchMock = await useRealService();
        for (const [select, sent] of [
          ['doi', 'id,display_name,doi'],
          ['["doi","title"]', 'id,display_name,doi,title'],
        ] as const) {
          const result = await runToolContract(searchEntitiesTool, {
            entity_type: 'works',
            id: 'W2626778328',
            select,
          });
          expect(result.isError).toBeFalsy();
          expect(sentSelect(fetchMock)).toBe(sent);
          expect((result.structuredContent as Structured).notice).toBeUndefined();
        }
        expect(conversionMetrics.add).not.toHaveBeenCalled();
      },
    );

    it('rejects a comma-holding select string with the switch off, as before', async () => {
      Object.assign(mockConfig, { selectStringInput: false });
      const fetchMock = await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        select: 'id,title',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(
            'select: Invalid input: expected array, received string',
          ),
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(conversionMetrics.add).not.toHaveBeenCalled();
    });

    it('joins a per_page clamp and a widening in one notice', async () => {
      await useRealService();
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        select: ['is_oa'],
        per_page: 150,
      });
      const { notice } = result.structuredContent as Structured;
      expect(notice).toContain('per_page 150 exceeds the maximum of 100; using per_page 100.');
      expect(notice).toContain('`is_oa` → `open_access`');
      expect(textOf(result)).toContain('using per_page 100');
    });

    it('discloses a summary_stats leaf widening, and keeps renames silent', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 25, next_cursor: null },
        results: [{ id: 'A1', display_name: 'A', summary_stats: { h_index: 121 } }],
      });
      const widened = await runToolContract(searchEntitiesTool, {
        entity_type: 'authors',
        select: ['h_index'],
      });
      expect((widened.structuredContent as Structured).notice).toContain(
        '`h_index` → `summary_stats`',
      );
      mockSearch.mockResolvedValue(sampleResult);
      const renamed = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        select: ['year', 'authors', 'abstract'],
      });
      expect((renamed.structuredContent as Structured).notice).toBeUndefined();
    });

    it('names the widened parent in a response_too_large hint', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [
          {
            id: 'https://openalex.org/W1',
            display_name: 'Wide',
            primary_location: { note: 'x'.repeat(8_000_000) },
          },
        ],
      });
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W1',
        select: ['primary_location.source'],
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'response_too_large',
            recovery: { hint: expect.stringContaining('top-level fields (`primary_location`)') },
          },
        },
      });
    });
  });

  /**
   * `corpus`, `include_pulled`, and `include_parts` widen OpenAlex's default works view. These
   * run the real service over a routed `fetch`, so the URLs pinned are the ones that ship: a list
   * path answers with `page`, a by-ID path with one record. (gh #149)
   */
  describe('works view inputs (gh #149)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const page = {
      meta: { count: 2, per_page: 2, next_cursor: null },
      results: [
        { id: 'https://openalex.org/W1', display_name: 'One', doi: 'https://doi.org/10.1/a' },
        { id: 'https://openalex.org/W2', display_name: 'Two', doi: 'https://doi.org/10.1/b' },
      ],
    };

    /** Route `mockSearch` to the real service; return every URL `fetch` was asked for. */
    function useRealService(body: Record<string, unknown> = page): URL[] {
      const urls: URL[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((input: unknown) => {
          const url = new URL(String(input));
          urls.push(url);
          const [, type, id] = url.pathname.split('/');
          if (url.hostname !== 'api.openalex.org' || !type) {
            return Promise.reject(new Error(`unmocked fetch: ${url.href}`));
          }
          const reply = id ? { id: `https://openalex.org/${id}`, display_name: 'Record' } : body;
          return Promise.resolve(new Response(JSON.stringify(reply), { status: 200 }));
        }),
      );
      return urls;
    }

    beforeEach(async () => {
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
    });

    async function call(args: Record<string, unknown>, body?: Record<string, unknown>) {
      const urls = useRealService(body);
      const result = await runToolContract(searchEntitiesTool, args as never);
      return {
        result,
        urls,
        queries: urls.map(queryOf),
        structured: result.structuredContent as Record<string, unknown>,
        text: textOf(result),
      };
    }

    describe('omitted: requests and surfaces are unchanged', () => {
      it('keeps a filtered works search byte-identical on the wire and both surfaces', async () => {
        const { queries, structured, text, result } = await call({
          entity_type: 'works',
          query: 'kelp',
          filters: { publication_year: '2020' },
          sort: '-cited_by_count',
          select: ['doi'],
          per_page: 2,
        });
        const echo =
          'entity_type=works | query="kelp" | filters={"publication_year":"2020"} | sort="-cited_by_count"';

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual([
          'search=kelp&filter=publication_year%3A2020&sort=cited_by_count%3Adesc&select=id%2Cdisplay_name%2Cdoi&per_page=2&cursor=*',
        ]);
        expect(structured).toEqual({ ...page, echo, totalCount: 2 });
        expect(text).toContain(`**Query:** \`${echo}\``);
      });

      it('keeps a seeded sample and its population request byte-identical', async () => {
        const { queries, result } = await call({
          entity_type: 'works',
          filters: { type: 'dataset' },
          select: ['doi'],
          sample: 2,
          seed: '7',
        });

        expect(result.isError).toBeFalsy();
        expect([...queries].sort()).toEqual([
          'filter=type%3Adataset&select=id%2Cdisplay_name%2Cdoi&per_page=1&cursor=*',
          'filter=type%3Adataset&select=id%2Cdisplay_name%2Cdoi&per_page=2&sample=2&seed=7',
        ]);
      });

      it('keeps an id lookup byte-identical, with no notice', async () => {
        const { queries, structured, result } = await call({
          entity_type: 'works',
          id: 'W2741809807',
          select: ['doi'],
        });

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual(['select=id%2Cdisplay_name%2Cdoi']);
        expect(structured.notice).toBeUndefined();
        expect(structured.echo).toBe('entity_type=works | id="W2741809807"');
      });

      it('lists authors without a works view parameter', async () => {
        const { queries, result } = await call({ entity_type: 'authors', select: ['orcid'] });

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual(['select=id%2Cdisplay_name%2Corcid&per_page=25&cursor=*']);
      });
    });

    describe('works lists', () => {
      it.each([
        [{ corpus: 'core' }, 'corpus=core', 'corpus=core'],
        [{ corpus: 'expansion' }, 'corpus=expansion', 'corpus=expansion'],
        [{ corpus: 'all' }, 'corpus=all', 'corpus=all'],
        [{ include_pulled: true }, 'include_pulled=true', 'include_pulled=true'],
        [{ include_pulled: false }, 'include_pulled=false', 'include_pulled=false'],
        [{ include_parts: true }, 'include_parts=true', 'include_parts=true'],
        [{ include_parts: false }, 'include_parts=false', 'include_parts=false'],
        [
          { include_parts: true, corpus: 'all', include_pulled: false },
          'corpus=all&include_pulled=false&include_parts=true',
          'corpus=all | include_pulled=false | include_parts=true',
        ],
      ])('sends %j and echoes it on both surfaces', async (view, onWire, echoed) => {
        const { queries, structured, text, result } = await call({
          entity_type: 'works',
          query: 'kelp',
          filters: { publication_year: '2020' },
          sort: '-cited_by_count',
          select: ['doi'],
          per_page: 2,
          ...view,
        });
        const echo = `entity_type=works | query="kelp" | filters={"publication_year":"2020"} | ${echoed} | sort="-cited_by_count"`;

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual([
          `search=kelp&filter=publication_year%3A2020&${onWire}&sort=cited_by_count%3Adesc&select=id%2Cdisplay_name%2Cdoi&per_page=2&cursor=*`,
        ]);
        expect(structured).toEqual({ ...page, echo, totalCount: 2 });
        expect(text).toContain(`**Query:** \`${echo}\``);
      });

      it('widens an openalex ID batch, which by default leaves out expansion works', async () => {
        const { queries, result } = await call({
          entity_type: 'works',
          filters: { openalex: 'W7071374342|W3023830374' },
          select: ['id'],
          corpus: 'all',
        });

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual([
          'filter=openalex%3AW7071374342%7CW3023830374&corpus=all&select=id%2Cdisplay_name&per_page=25&cursor=*',
        ]);
      });

      it('sends the view on a semantic page', async () => {
        const { queries, result } = await call({
          entity_type: 'works',
          query: 'kelp forest datasets',
          search_mode: 'semantic',
          select: ['doi'],
          per_page: 10,
          corpus: 'expansion',
          include_pulled: true,
        });

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual([
          'search.semantic=kelp+forest+datasets&corpus=expansion&include_pulled=true&select=id%2Cdisplay_name%2Cdoi&per_page=10',
        ]);
      });

      it('sends the view on a sample and on its population request alike', async () => {
        const { queries, result } = await call({
          entity_type: 'works',
          filters: { type: 'dataset' },
          select: ['doi'],
          sample: 2,
          seed: '7',
          corpus: 'all',
          include_parts: false,
        });

        expect(result.isError).toBeFalsy();
        expect([...queries].sort()).toEqual([
          'filter=type%3Adataset&corpus=all&include_parts=false&select=id%2Cdisplay_name%2Cdoi&per_page=1&cursor=*',
          'filter=type%3Adataset&corpus=all&include_parts=false&select=id%2Cdisplay_name%2Cdoi&per_page=2&sample=2&seed=7',
        ]);
      });

      it('sends the view again with a cursor', async () => {
        const { queries } = await call({
          entity_type: 'works',
          filters: { cites: 'W3023830374' },
          select: ['id'],
          corpus: 'all',
          cursor: 'next-page',
        });

        expect(queries).toEqual([
          'filter=cites%3AW3023830374&corpus=all&select=id%2Cdisplay_name&per_page=25&cursor=next-page',
        ]);
      });

      it('names the view in the no-matches notice of an empty first page', async () => {
        const { structured, text } = await call(
          { entity_type: 'works', filters: { type: 'dataset' }, corpus: 'expansion' },
          { meta: { count: 0, per_page: 25, next_cursor: null }, results: [] },
        );
        const expected =
          'No matches for entity_type=works | filters={"type":"dataset"} | corpus=expansion. Try broadening the query, removing filters, or switching search_mode.';

        expect(readMarkdown(String(structured.notice))).toBe(expected);
        expect(readMarkdown(text)).toContain(expected);
      });
    });

    describe('id lookups', () => {
      it('sends none of them and names all three in the precedence notice', async () => {
        const { queries, structured, text, result } = await call({
          entity_type: 'works',
          id: 'W7071374342',
          select: ['doi'],
          corpus: 'all',
          include_pulled: true,
          include_parts: false,
        });
        const expected =
          '`id` takes precedence — corpus, include_pulled, include_parts were not applied, and the record below is the entity at that ID regardless of them. Drop `id` to run them as a search.';

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual(['select=id%2Cdisplay_name%2Cdoi']);
        expect(structured.echo).toBe('entity_type=works | id="W7071374342"');
        expect(structured.notice).toBe(expected);
        expect(text).toContain(expected);
      });

      it('names a lone false value too', async () => {
        const { structured } = await call({
          entity_type: 'works',
          id: 'W2741809807',
          include_pulled: false,
        });
        expect(structured.notice).toBe(
          '`id` takes precedence — include_pulled was not applied, and the record below is the entity at that ID regardless of it. Drop `id` to run it as a search.',
        );
      });

      it('answers an authors id lookup under corpus, naming it', async () => {
        const { queries, structured, result } = await call({
          entity_type: 'authors',
          id: 'A5023888391',
          select: ['orcid'],
          corpus: 'all',
        });

        expect(result.isError).toBeFalsy();
        expect(queries).toEqual(['select=id%2Cdisplay_name%2Corcid']);
        expect(structured.notice).toBe(
          '`id` takes precedence — corpus was not applied, and the record below is the entity at that ID regardless of it. Drop `id` to run it as a search.',
        );
      });

      it('lists them after the search criteria in the precedence notice', async () => {
        const { structured } = await call({
          entity_type: 'works',
          id: 'W2741809807',
          query: 'kelp',
          filters: { is_oa: 'true' },
          corpus: 'all',
          sort: '-cited_by_count',
        });
        expect(structured.notice).toBe(
          '`id` takes precedence — query, filters, corpus, sort were not applied, and the record below is the entity at that ID regardless of them. Drop `id` to run them as a search.',
        );
      });
    });

    describe('works_only_input', () => {
      const RECOVERY =
        'Drop corpus, include_pulled, include_parts, and rerank, or set entity_type to works: only works have an expansion corpus, pulled works, and components, and only a works search can be reranked. An `id` lookup ignores them.';

      it.each([
        ['authors', { corpus: 'all' }, ['corpus'], '`corpus` applies'],
        ['sources', { corpus: 'core' }, ['corpus'], '`corpus` applies'],
        ['institutions', { include_pulled: true }, ['include_pulled'], '`include_pulled` applies'],
        ['topics', { include_pulled: false }, ['include_pulled'], '`include_pulled` applies'],
        ['keywords', { include_parts: true }, ['include_parts'], '`include_parts` applies'],
        ['publishers', { include_parts: false }, ['include_parts'], '`include_parts` applies'],
        ['funders', { corpus: 'expansion' }, ['corpus'], '`corpus` applies'],
        [
          'awards',
          { corpus: 'all', include_pulled: true, include_parts: false },
          ['corpus', 'include_pulled', 'include_parts'],
          '`corpus`, `include_pulled`, `include_parts` apply',
        ],
      ])(
        'rejects a %s list carrying %j before any request, on both surfaces',
        async (entityType, view, inputs, lead) => {
          const { urls, structured, text, result } = await call({
            entity_type: entityType,
            query: 'kelp',
            ...view,
          });
          const message = `${lead} to works lists only — entity_type is "${entityType}".`;

          expect(result.isError).toBe(true);
          expect(urls).toHaveLength(0);
          expect(structured).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              message,
              data: {
                reason: 'works_only_input',
                entityType,
                inputs,
                recovery: { hint: RECOVERY },
              },
            },
          });
          // content[] escapes the message's code spans, so it reads back literally once rendered.
          const shown = readMarkdown(text);
          expect(shown).toContain(message);
          expect(shown).toContain(RECOVERY);
          expect(shown).toContain('works_only_input');
        },
      );

      it('declares the reason as a handler-local ValidationError', () => {
        const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'works_only_input');
        expect(entry).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          recovery: RECOVERY,
        });
        expect(entry).not.toHaveProperty('thrownBy');
      });
    });

    it.each([
      [{ corpus: 'bogus' }, 'corpus: Invalid option: expected one of "core"|"expansion"|"all"'],
      [{ include_pulled: 'maybe' }, 'include_pulled: Invalid input: expected boolean'],
      [{ include_parts: 1 }, 'include_parts: Invalid input: expected boolean'],
    ])('rejects %j before any request', async (view, issue) => {
      const { urls, text, result } = await call({ entity_type: 'works', ...view });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(readMarkdown(text)).toContain(issue);
      expect(urls).toHaveLength(0);
    });

    it('describes the default view, the cursor rule, and the id rule', () => {
      const { corpus, include_pulled, include_parts, cursor, id } = searchEntitiesTool.input.shape;
      expect(
        z.toJSONSchema(searchEntitiesTool.input, { io: 'input' }).properties?.corpus,
      ).toMatchObject({ enum: ['core', 'expansion', 'all'] });
      for (const field of [corpus, include_pulled, include_parts]) {
        expect(field.description).toMatch(/default view/);
        expect(field.description).toMatch(/cursor/);
        expect(field.description).toMatch(/works_only_input/);
      }
      expect(corpus.description).toMatch(/expansion/);
      expect(include_pulled.description).toMatch(/retracted, withdrawn, or removed/);
      expect(include_parts.description).toMatch(/components of other works/);
      expect(cursor.description).toMatch(/corpus/);
      expect(id.description).toMatch(/`corpus`, `include_pulled`, `include_parts`/);
      expect(searchEntitiesTool.description).toMatch(/default view/);
      const echo = searchEntitiesTool.enrichment?.echo.description ?? '';
      expect(echo).toMatch(/corpus/);
    });
  });

  /** Root-key aliases: each reaches its target, exactly as the canonical key does. (gh #138) */
  describe('input aliases (gh #138)', () => {
    /** Arguments as a client sends them: untyped, so the alias keys reach the framework's parse. */
    const call = (args: Record<string, unknown>) =>
      runToolContract(searchEntitiesTool, args as never);

    it('reads entity as entity_type', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const result = await call({ entity: 'works', id: 'W2626778328' });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'works', id: 'W2626778328' }),
        expect.anything(),
      );
    });

    it('reads limit as per_page, clamping 500 with the per_page notice', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const one = await call({ entity_type: 'works', filters: { type: 'article' }, limit: 1 });
      expect(one.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ perPage: 1 }),
        expect.anything(),
      );
      const clamped = await call({ entity_type: 'works', limit: 500 });
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ perPage: 100 }),
        expect.anything(),
      );
      expect((clamped.structuredContent as { notice?: string }).notice).toContain(
        'per_page 500 exceeds the maximum of 100; using per_page 100.',
      );
    });

    it('reports a bad limit under per_page', async () => {
      const result = await call({ entity_type: 'works', limit: 0 });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result.content);
      expect(text).toContain('per_page');
      expect(text).toContain('Validated limit as per_page.');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it.each([
      [{ entity: 'works', entity_type: 'works' }, 'entity is an alias of entity_type'],
      [{ entity_type: 'works', limit: 5, per_page: 5 }, 'limit is an alias of per_page'],
    ])('rejects an alias sent beside its target: %j', async (args, hint) => {
      const result = await call(args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(`${hint}; send one of them, not both.`);
      expect(mockSearch).not.toHaveBeenCalled();
    });
  });

  /**
   * Run one call through the contract and the real service against a stubbed `fetch` that answers
   * every request with `upstream`, and return the parameters each request carried.
   */
  async function searchOnWire(
    args: Record<string, unknown>,
    upstream: object = { meta: { count: 0, per_page: 25, next_cursor: null }, results: [] },
    status = 200,
  ) {
    const fetchMock = vi.fn((_input: unknown) =>
      Promise.resolve(new Response(JSON.stringify(upstream), { status })),
    );
    vi.stubGlobal('fetch', fetchMock);
    const actual = await vi.importActual<typeof import('@/services/openalex/openalex-service.js')>(
      '@/services/openalex/openalex-service.js',
    );
    actual.initOpenAlexService();
    const service = actual.getOpenAlexService();
    mockSearch.mockImplementation((...call: unknown[]) =>
      service.search(...(call as [SearchParams, Context])),
    );
    const result = await runToolContract(searchEntitiesTool, args as never);
    const structured = result.structuredContent as {
      echo?: string;
      error?: { data: { reason?: string; recovery?: { hint: string } }; message: string };
      meta?: Record<string, unknown>;
      notice?: string;
      results?: Record<string, unknown>[];
    };
    return {
      result,
      structured,
      text: textOf(result),
      sent: fetchMock.mock.calls.map(([url]) =>
        Object.fromEntries(new URL(String(url)).searchParams),
      ),
    };
  }

  /**
   * OpenAlex reads a `!` that opens a search as NOT over the whole search, so a name such as the
   * !Kung San came back as every record that does not match it. The forms themselves are tabled in
   * `query-input.test.ts`; these cases prove what each one sends, and what both surfaces say.
   * (gh #187)
   */
  describe('a query that opens with "!" (gh #187)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const DROPPED =
      'The `!` at the start of `query` was dropped: OpenAlex reads it as NOT and returns every record that does not match the rest.';
    const READ_AS_NOT =
      'OpenAlex reads the `!` at the start of `query` as NOT, so this search matches the records that do not match the rest of `query`.';
    const MODES = [
      ['keyword', 'search'],
      ['exact', 'search.exact'],
    ] as const;

    it.each(MODES)(
      '%s mode searches a name without its "!", and says so',
      async (mode, parameter) => {
        const { sent, structured, text } = await searchOnWire({
          entity_type: 'works',
          query: '!Kung San',
          search_mode: mode,
          filters: { publication_year: '2020' },
        });

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ [parameter]: 'Kung San', filter: 'publication_year:2020' });
        expect(structured.echo).toContain('query="Kung San"');
        expect(structured.notice).toContain(DROPPED);
        expect(structured.notice).toContain('This searched `query="Kung San"`.');
        expect(quotedNotice(text).quoted).toBe(structured.notice);
        expect(text).toContain('query="Kung San"');
      },
    );

    it.each(MODES)(
      '%s mode sends a negated phrase as typed, and says it ran as NOT',
      async (mode, parameter) => {
        const { sent, structured, text } = await searchOnWire({
          entity_type: 'works',
          query: '!"Kung San" AND women',
          search_mode: mode,
        });

        expect(sent.map((params) => params[parameter])).toEqual(['!"Kung San" AND women']);
        expect(structured.echo).toContain('query="!\\"Kung San\\" AND women"');
        expect(structured.notice).toContain(READ_AS_NOT);
        expect(structured.notice).not.toContain(DROPPED);
        expect(quotedNotice(text).quoted).toBe(structured.notice);
      },
    );

    it.each(MODES)(
      '%s mode fails a query with no text before any request',
      async (mode, _parameter) => {
        for (const query of ['!!!', '""', '!""', '"', ' ']) {
          const { result, sent, structured, text } = await searchOnWire({
            entity_type: 'authors',
            query,
            search_mode: mode,
            filters: { has_orcid: 'true' },
          });

          expect(sent, query).toEqual([]);
          expect(result.isError, query).toBe(true);
          expect(structured.error?.data.reason, query).toBe('query_without_text');
          expect(structured.error?.data.recovery?.hint).toBe(
            'Put the text to search for in `query`, or omit `query` to list records by `filters` alone.',
          );
          expect(readMarkdown(text)).toContain(
            'or omit `query` to list records by `filters` alone.',
          );
        }
      },
    );

    it.each(MODES)(
      '%s mode sends every other query as typed, with no word about "!"',
      async (mode, parameter) => {
        for (const query of ['...', '"!"', ' !Kung San', 'Kung !San', '"!Kung San"', 'NOT kung']) {
          const { sent, structured } = await searchOnWire(
            { entity_type: 'works', query, search_mode: mode },
            {
              meta: { count: 1, per_page: 25, next_cursor: null },
              results: [{ id: 'https://openalex.org/W1', display_name: 'A' }],
            },
          );

          expect(
            sent.map((params) => params[parameter]),
            query,
          ).toEqual([query]);
          expect(structured.notice, query).toBeUndefined();
        }
      },
    );

    it('leaves a semantic query as typed, with no word about "!"', async () => {
      for (const query of ['!Kung San', '!"Kung San"', '!!!']) {
        const { sent, structured } = await searchOnWire({
          entity_type: 'works',
          query,
          search_mode: 'semantic',
        });

        expect(sent.map((params) => params['search.semantic'])).toEqual([query]);
        expect(structured.echo).toContain(`query=${JSON.stringify(query)}`);
        expect(structured.notice).not.toContain('NOT');
      }
    });

    it('says nothing about "!" on an id lookup, which reads no query', async () => {
      for (const query of ['!Kung San', '!"Kung San"', '!!!']) {
        const { result, sent, structured } = await searchOnWire(
          { entity_type: 'works', id: 'W2741809807', query },
          { id: 'https://openalex.org/W2741809807', display_name: 'The state of OA' },
        );

        expect(result.isError, query).toBeFalsy();
        expect(Object.keys(sent[0] ?? {})).toEqual(['select']);
        expect(structured.notice).toContain('query was not applied');
        expect(structured.notice).not.toContain('NOT');
      }
    });

    it('still negates a filter value that opens with "!"', async () => {
      const { sent, structured } = await searchOnWire({
        entity_type: 'works',
        filters: { 'title.search': '!kung' },
      });

      expect(sent[0]?.filter).toBe('title.search:!kung');
      expect(structured.notice).not.toContain('NOT');
    });
  });

  /**
   * `rerank` doubles the price of a search, so it goes out only when the caller set it, and a
   * combination OpenAlex refuses fails before a request. The pages are trimmed from live answers to
   * `does remote work reduce employee productivity` at 60 a page, 2026-12-29. (gh #194)
   */
  describe('rerank (gh #194)', () => {
    beforeEach(() => {
      Object.assign(mockConfig, { selectStringInput: true });
    });
    afterEach(() => {
      Object.assign(mockConfig, { selectStringInput: undefined });
      vi.unstubAllGlobals();
    });

    const QUESTION = 'does remote work reduce employee productivity';
    const search = { entity_type: 'works', query: QUESTION, rerank: true };
    const RERANKED = {
      meta: {
        count: 158_263,
        db_response_time_ms: 14,
        page: null,
        per_page: 60,
        next_cursor: 'rr.eyJvIjogNjB9',
        groups_count: null,
        reranked: true,
        cost_usd: 0.002,
      },
      results: [
        {
          id: 'https://openalex.org/W7219459930',
          display_name: 'The impact of remote work on employee productivity',
          rerank_score: 0.96,
        },
        {
          id: 'https://openalex.org/W4323046686',
          display_name:
            'The Impact of Work-from-Home on Employee Performance and Productivity: A Systematic Review',
          rerank_score: 0.95,
        },
      ],
    };
    /** Results 99 to 102: OpenAlex marks the page reranked, and scores only the first 100. */
    const CROSSING = {
      meta: { ...RERANKED.meta, next_cursor: 'Ils0MC4zMzQzNjJd' },
      results: [
        {
          id: 'https://openalex.org/W7204440878',
          display_name: 'IMPACT OF WORK-LIFE BALANCE ON EMPLOYEE JOB SATISFACTION',
          rerank_score: 0.08,
        },
        {
          id: 'https://openalex.org/W4206799606',
          display_name:
            'Working from Home: Unraveling the Employment Law Implications of the Remote Office',
          rerank_score: 0.07,
        },
        {
          id: 'https://openalex.org/W4311104037',
          display_name:
            'Telework Implications on Work-Life Balance, Productivity, and Health of Different Generations of Romanian Employees',
        },
      ],
    };
    const PAST_WINDOW = {
      meta: {
        ...RERANKED.meta,
        count: 158_214,
        next_cursor: 'IlszNy45ODY3Ml0=',
        reranked: false,
        rerank_reason: 'past_window',
        cost_usd: 0.001,
      },
      results: [
        {
          id: 'https://openalex.org/W4402864109',
          display_name: 'Working Remotely? Selection, Treatment, and the Market for Remote Work',
        },
      ],
    };
    const DEFAULT_WORKS_SELECT =
      'id,display_name,doi,publication_year,type,cited_by_count,is_retracted,is_pulled,pull_notice_works,open_access,primary_topic,primary_location,best_oa_location';

    it.each([
      ['left out', {}],
      ['false', { rerank: false }],
    ])('%s: nothing of it is sent, echoed, or returned', async (_label, extra) => {
      const { sent, structured, text } = await searchOnWire(
        { entity_type: 'works', query: QUESTION, ...extra },
        {
          meta: { count: 1, per_page: 25, next_cursor: null },
          results: [{ id: 'https://openalex.org/W1', display_name: 'One' }],
        },
      );

      expect(sent).toEqual([
        { search: QUESTION, select: DEFAULT_WORKS_SELECT, per_page: '25', cursor: '*' },
      ]);
      expect(structured).toEqual({
        meta: { count: 1, per_page: 25, next_cursor: null },
        results: [{ id: 'https://openalex.org/W1', display_name: 'One' }],
        echo: `entity_type=works | query="${QUESTION}"`,
        totalCount: 1,
      });
      expect(text).not.toMatch(/rerank/i);
    });

    it('sends it once, and shows each score and meta.reranked on both surfaces', async () => {
      const { sent, structured, text } = await searchOnWire(search, RERANKED);

      expect(sent).toEqual([
        {
          search: QUESTION,
          rerank: 'true',
          select: `${DEFAULT_WORKS_SELECT},rerank_score`,
          per_page: '25',
          cursor: '*',
        },
      ]);
      expect(structured.echo).toBe(`entity_type=works | query="${QUESTION}" | rerank=true`);
      expect(structured.meta).toEqual({
        count: 158_263,
        per_page: 60,
        next_cursor: 'rr.eyJvIjogNjB9',
        reranked: true,
      });
      expect(structured.results?.map((record) => record.rerank_score)).toEqual([0.96, 0.95]);
      expect(structured.notice).toBeUndefined();
      expect(text).toContain('**Reranked:** true');
      expect(readMarkdown(text)).toMatch(/Rerank Score: 0\.96[\s\S]*Rerank Score: 0\.95/);
      expect(text).toContain('rerank=true');
    });

    it.each([
      ['a list of its own', ['doi'], 'id,display_name,doi,rerank_score'],
      ['a list naming the score', ['rerank_score', 'doi'], 'id,display_name,rerank_score,doi'],
      ['a comma-joined string', 'doi,year', 'id,display_name,doi,publication_year,rerank_score'],
      ['a comma-joined string naming it', 'rerank_score,doi', 'id,display_name,rerank_score,doi'],
      ['every field', ['*'], undefined],
    ])('selects rerank_score beside %s', async (_label, select, sentSelect) => {
      const { sent, structured } = await searchOnWire({ ...search, select }, RERANKED);

      expect(sent.map((params) => params.select)).toEqual([sentSelect]);
      expect(structured.results?.map((record) => record.rerank_score)).toEqual([0.96, 0.95]);
      expect(structured.notice ?? '').not.toContain('reranked');
    });

    it.each([
      ['exact mode', { query: QUESTION, search_mode: 'exact' }, { 'search.exact': QUESTION }],
      [
        'a .search filter alone',
        { filters: { 'title_and_abstract.search': QUESTION } },
        { filter: `title_and_abstract.search:${QUESTION}` },
      ],
      [
        'a .search.exact filter alone',
        { filters: { 'title.search.exact': 'telework', is_oa: 'true' } },
        { filter: 'title.search.exact:telework,is_oa:true' },
      ],
      [
        'a name without its "!"',
        { query: '!Kung San', filters: { publication_year: '2020' } },
        { search: 'Kung San', filter: 'publication_year:2020' },
      ],
      [
        'an oversized page',
        { query: QUESTION, per_page: 500 },
        { search: QUESTION, per_page: '100' },
      ],
      ['the whole corpus', { query: QUESTION, corpus: 'all' }, { search: QUESTION, corpus: 'all' }],
    ])('reranks %s', async (_label, args, expected) => {
      const { result, sent } = await searchOnWire(
        { entity_type: 'works', rerank: true, ...args },
        RERANKED,
      );

      expect(result.isError).toBeFalsy();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ ...expected, rerank: 'true' });
    });

    it.each(['-relevance_score', 'relevance_score', ' -relevance_score ', 'relevance_score:desc'])(
      'accepts sort %j, which is the order it reranks',
      async (sort) => {
        const { sent } = await searchOnWire({ ...search, sort }, RERANKED);
        expect(sent).toEqual([
          expect.objectContaining({ rerank: 'true', sort: 'relevance_score:desc' }),
        ]);
      },
    );

    it.each([
      ['rerank_with_sort', { sort: '-cited_by_count' }, 'sort'],
      ['rerank_with_sort', { sort: '-relevance_score,-publication_date' }, 'sort'],
      ['rerank_with_sort', { sort: 'relevance_score:asc' }, 'sort'],
      ['rerank_with_sample', { sample: 10 }, 'sample'],
      ['rerank_with_semantic', { search_mode: 'semantic' }, 'search_mode'],
      ['rerank_without_search', { query: undefined }, 'query'],
      ['rerank_without_search', { query: undefined, filters: { is_oa: 'true' } }, 'query'],
    ] as const)('fails as %s for %j before any request', async (reason, extra, input) => {
      const { result, sent, structured, text } = await searchOnWire(
        JSON.parse(JSON.stringify({ ...search, ...extra })),
        RERANKED,
      );
      const declared = searchEntitiesTool.errors?.find((entry) => entry.reason === reason);

      expect(sent).toEqual([]);
      expect(result.isError).toBe(true);
      expect(structured.error?.data.reason).toBe(reason);
      expect(structured.error?.data.recovery?.hint).toBe(declared?.recovery);
      expect(structured.error?.message).toContain(input);
      expect(declared?.recovery).toContain(input);
      expect(declared?.recovery).toContain('drop `rerank`');
      expect(readMarkdown(text)).toContain(declared?.recovery);
    });

    it('fails as works_only_input on another entity type, and only when it is true', async () => {
      const refused = await searchOnWire({
        entity_type: 'authors',
        query: 'jennifer doudna',
        rerank: true,
        corpus: 'all',
      });
      expect(refused.sent).toEqual([]);
      expect(refused.structured.error).toMatchObject({
        message: '`corpus`, `rerank` apply to works lists only — entity_type is "authors".',
        data: { reason: 'works_only_input', inputs: ['corpus', 'rerank'] },
      });

      const plain = await searchOnWire({
        entity_type: 'authors',
        query: 'jennifer doudna',
        rerank: false,
      });
      expect(plain.result.isError).toBeFalsy();
      expect(plain.sent[0]).not.toHaveProperty('rerank');
    });

    it('is not sent on an id lookup, whose notice names it', async () => {
      const { sent, structured } = await searchOnWire(
        { entity_type: 'works', id: 'W2741809807', rerank: true, sort: '-cited_by_count' },
        { id: 'https://openalex.org/W2741809807', display_name: 'The state of OA' },
      );

      expect(sent).toEqual([{ select: DEFAULT_WORKS_SELECT }]);
      expect(structured.echo).toBe('entity_type=works | id="W2741809807"');
      expect(structured.notice).toBe(
        '`id` takes precedence — sort, rerank were not applied, and the record below is the entity at that ID regardless of them. Drop `id` to run them as a search.',
      );
      expect(structured.meta).not.toHaveProperty('reranked');
    });

    it('counts the records past result 100 on the page that crosses it', async () => {
      const { sent, structured, text } = await searchOnWire(
        { ...search, per_page: 60, cursor: 'rr.eyJvIjogNjB9' },
        CROSSING,
      );

      expect(sent[0]).toMatchObject({ rerank: 'true', cursor: 'rr.eyJvIjogNjB9', per_page: '60' });
      expect(structured.meta).toMatchObject({ reranked: true });
      expect(structured.notice).toBe(
        'OpenAlex reranks only the first 100 results of a search, so the records here with no `rerank_score` (1 of 3) were not reranked and follow in the normal relevance order.',
      );
      expect(quotedNotice(text).quoted).toBe(structured.notice);
    });

    it('says a page past result 100 was not reranked, and why', async () => {
      const { structured, text } = await searchOnWire(
        { ...search, per_page: 60, cursor: 'Ils0MC4zMzQzNjJd' },
        PAST_WINDOW,
      );

      expect(structured.meta).toMatchObject({ reranked: false, rerank_reason: 'past_window' });
      expect(structured.notice).toBe(
        'OpenAlex did not rerank this page (`past_window`): it is past result 100, the last one OpenAlex reranks, or its `cursor` came from a page fetched without `rerank`. Its records are in the normal relevance order and carry no `rerank_score`.',
      );
      expect(quotedNotice(text).quoted).toBe(structured.notice);
      expect(readMarkdown(text)).toContain('Reranked: false — past_window');
    });

    it('passes on a reason it does not know, as given', async () => {
      const { structured, text } = await searchOnWire(search, {
        ...PAST_WINDOW,
        meta: { ...PAST_WINDOW.meta, rerank_reason: 'model_*busy*' },
      });

      expect(structured.meta).toMatchObject({ reranked: false, rerank_reason: 'model_*busy*' });
      expect(readMarkdown(structured.notice ?? '')).toBe(
        'OpenAlex did not rerank this page and gave the reason "model_*busy*". Its records are in the normal relevance order and carry no rerank_score.',
      );
      expect(readMarkdown(text)).toContain('Reranked: false — model_*busy*');
    });

    it('gives only the no-match notice when a reranked search finds nothing', async () => {
      const { structured } = await searchOnWire(search, {
        meta: { ...RERANKED.meta, count: 0, next_cursor: null },
        results: [],
      });
      expect(structured.notice).toMatch(/^No matches for .*rerank=true\. Try broadening/);
    });

    it('passes on meta.reranked for a reranked cursor sent without rerank, asking for none', async () => {
      const { sent, structured } = await searchOnWire(
        { entity_type: 'works', query: QUESTION, select: ['id'], cursor: 'rr.eyJvIjogNjB9' },
        { ...RERANKED, results: [{ id: 'https://openalex.org/W1', display_name: 'One' }] },
      );
      expect(sent[0]).not.toHaveProperty('rerank');
      expect(sent[0]?.select).toBe('id,display_name');
      expect(structured.meta).toMatchObject({ reranked: true });
      expect(structured.notice).toBeUndefined();
    });

    it('is off by default, and says what it costs, what it needs, and that a cursor drops it', () => {
      const { cursor, id, rerank, sort } = searchEntitiesTool.input.shape;
      const { properties } = z.toJSONSchema(searchEntitiesTool.input, { io: 'input' });
      expect(properties?.rerank).toMatchObject({ type: 'boolean', default: false });
      expect(rerank.description).toContain('$0.002 instead of $0.001');
      expect(rerank.description).toContain('send it on every page');
      expect(cursor.description).toContain('`include_parts`, or `rerank`');
      expect(id.description).toContain('`rerank`');
      expect(sort.description).toContain('With `rerank`, only "-relevance_score" alone');
      expect(searchEntitiesTool.enrichment?.echo.description).toContain('rerank');
    });

    it('passes on the message of a refusal it cannot foresee', async () => {
      const message =
        'rerank=true needs a search (search=, search.title_abstract_keywords=, or a .search filter).';
      const { sent, structured } = await searchOnWire(
        { entity_type: 'works', filters: { 'title.search': '!telework' }, rerank: true },
        { error: 'Invalid query parameters error.', message },
        400,
      );
      expect(sent).toHaveLength(1);
      expect(structured.error).toMatchObject({
        message,
        data: { reason: 'upstream_invalid_params_other' },
      });
    });
  });

  /**
   * An arXiv `id` under works runs through the real service against a routed `fetch`; these cases
   * prove the tool's wiring — the notice on both surfaces, the budget, and the error envelopes —
   * while the lookup itself is tabled in the service suite. (gh #137)
   */
  describe('arXiv ids (gh #137)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    const BUDGET = (cost: number) => ({
      'x-ratelimit-cost-usd': String(cost),
      'x-ratelimit-remaining-usd': '0.5',
      'x-ratelimit-reset': '100',
    });
    const ARXIV_LOCATION = (id: string) => ({
      landing_page_url: `https://arxiv.org/abs/${id}`,
      source: { id: 'https://openalex.org/S4306400194' },
    });

    /** Route `mockSearch` to the real service; `fetch` answers from `routes` by path. */
    async function useRealService(routes: Record<string, () => Response>) {
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        const route = url.hostname === 'api.openalex.org' ? routes[url.pathname] : undefined;
        return route
          ? Promise.resolve(route())
          : Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
      });
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
      return () => fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
    }

    const work = (id: string) => () =>
      new Response(JSON.stringify({ id: `https://openalex.org/${id}`, display_name: 'A paper' }), {
        status: 200,
        headers: BUDGET(0),
      });
    const missing = () => new Response('<!doctype html><title>404</title>', { status: 404 });
    const list = (rows: unknown[]) => () =>
      new Response(JSON.stringify({ meta: { count: rows.length }, results: rows }), {
        status: 200,
        headers: BUDGET(0.0001),
      });
    const contentText = (result: { content?: { type: string; text?: string }[] }) =>
      (result.content ?? []).map((block) => block.text ?? '').join('\n');

    it.each([
      'https://arxiv.org/abs/1706.03762v5',
      'http://doi.org/10.48550/arXiv.1706.03762v5',
      'https://dx.doi.org/10.48550/arXiv.1706.03762v5',
    ])('names the dropped version of %s on both surfaces at no cost', async (id) => {
      const requests = await useRealService({
        '/works/doi:10.48550/arXiv.1706.03762': work('W2626778328'),
      });

      const result = await runToolContract(searchEntitiesTool, { entity_type: 'works', id });

      expect(result.isError).toBeFalsy();
      expect(requests()).toEqual(['/works/doi:10.48550/arXiv.1706.03762']);
      const notice =
        'Version v5 was dropped from arXiv ID 1706.03762v5: OpenAlex keeps one work per arXiv paper, not one per version, so it was looked up as 1706.03762.';
      expect(result.structuredContent).toMatchObject({
        results: [{ id: 'https://openalex.org/W2626778328' }],
        notice,
        budget: { costUsd: 0 },
      });
      expect(contentText(result)).toContain(notice);
    });

    it('sets no notice on an unversioned arXiv ID its DOI finds', async () => {
      await useRealService({ '/works/doi:10.48550/arXiv.1706.03762': work('W2626778328') });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'arXiv:1706.03762',
      });

      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it('discloses the billed landing-page lookup and counts it in budget, on both surfaces', async () => {
      const requests = await useRealService({
        '/works/doi:10.48550/arXiv.2608.25542': missing,
        '/works': list([
          { id: 'https://openalex.org/W7204606861', locations: [ARXIV_LOCATION('2608.25542')] },
        ]),
        '/works/W7204606861': work('W7204606861'),
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: '2608.25542',
      });

      expect(requests()).toEqual([
        '/works/doi:10.48550/arXiv.2608.25542',
        '/works',
        '/works/W7204606861',
      ]);
      const structured = result.structuredContent as {
        notice: string;
        budget: { costUsd: number };
      };
      expect(structured.notice).toContain('found by its landing page');
      expect(structured.notice).toContain('($0.0001)');
      expect(structured.budget.costUsd).toBe(0.0001);
      const text = contentText(result);
      expect(text).toContain('found by its landing page');
      expect(text).toContain('$0.0001 this call');
    });

    it('joins the arXiv notice with the id-precedence notice', async () => {
      await useRealService({ '/works/doi:10.48550/arXiv.1706.03762': work('W2626778328') });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: '1706.03762v2',
        query: 'attention',
      });

      const { notice } = result.structuredContent as { notice: string };
      expect(notice).toContain('Version v2 was dropped');
      expect(notice).toContain('`id` takes precedence — query was not applied');
    });

    it('sends an arXiv-shaped id under another entity_type as written, failing on its 404', async () => {
      const requests = await useRealService({ '/authors/1706.03762': missing });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'authors',
        id: '1706.03762',
      });

      expect(requests()).toEqual(['/authors/1706.03762']);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'entity_not_found' } },
      });
    });

    it('fails a miss on both lookups with the contract recovery, on both surfaces', async () => {
      await useRealService({
        '/works/doi:10.48550/arXiv.9999.99999': missing,
        '/works': list([]),
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: '9999.99999',
      });

      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'entity_not_found');
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: expect.stringContaining('none has an arXiv location at its landing page'),
          data: { reason: 'entity_not_found', recovery: { hint: entry?.recovery } },
        },
      });
      expect(entry?.recovery).toContain('search works by its title');
      expect(contentText(result)).toContain('search works by its title');
    });

    it('carries the candidates and their hint onto the envelope', async () => {
      await useRealService({
        '/works/doi:10.48550/arXiv.2608.25542': missing,
        '/works': list([
          { id: 'https://openalex.org/W1', locations: [ARXIV_LOCATION('2608.25542')] },
          { id: 'https://openalex.org/W2', locations: [ARXIV_LOCATION('2608.25542')] },
        ]),
      });

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: '2608.25542',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'entity_not_found',
            candidates: ['W1', 'W2'],
            recovery: { hint: expect.stringContaining('data.candidates') },
          },
        },
      });
      expect(contentText(result)).toContain('W1, W2');
    });

    it('carries a failed landing-page lookup as entity_not_found with its retry hint', async () => {
      vi.useFakeTimers();
      await useRealService({
        '/works/doi:10.48550/arXiv.2608.25542': missing,
        '/works': () => new Response(JSON.stringify({ error: 'down' }), { status: 503 }),
      });

      const pending = runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: '2608.25542',
      });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            fallbackFailedReason: 'upstream_unavailable',
            recovery: { hint: expect.stringMatching(/^Retry the call/) },
          },
        },
      });
    });

    it('declares the arXiv misses in the entity_not_found entry', () => {
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'entity_not_found');
      expect(entry?.when).toContain('data.candidates');
      expect(entry?.when).toContain('data.fallbackFailedReason');
      expect(entry?.thrownBy).toBe('service');
    });
  });

  /**
   * Dotted `select` under a retired field surfaces OpenAlex's retirement notice across lookup,
   * list, comma-joined select strings, and `slice.field`. (gh #160)
   */
  describe('dotted select retired-field head probe (gh #160)', () => {
    const VOLUME_ID_400 = {
      error: 'Invalid query parameters error.',
      message: `volume.id is not a valid select field. Valid fields for select are: ${'id, doi, title, display_name, '.repeat(30)}created_date.`,
    };
    const VOLUME_RETIRED_400 = {
      error: 'Invalid query parameters error.',
      message:
        "volume was retired on 14 November 2026: a work's book is now one of its parent_works. Use select=parent_works (each entry has the same id and display_name, plus link_type).",
    };

    beforeEach(() => {
      Object.assign(mockConfig, { selectStringInput: true });
    });

    afterEach(() => {
      Object.assign(mockConfig, { selectStringInput: undefined });
      vi.unstubAllGlobals();
    });

    async function wireRealService(answer: (url: URL) => Response) {
      const urls: URL[] = [];
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        urls.push(url);
        return Promise.resolve(answer(url));
      });
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...args: unknown[]) =>
        service.search(...(args as [SearchParams, Context])),
      );
      return { urls };
    }

    it.each([
      ['lookup array select', { entity_type: 'works', id: 'W2741809807', select: ['volume.id'] }],
      [
        'lookup comma-joined select',
        { entity_type: 'works', id: 'W2741809807', select: 'doi,volume.id' },
      ],
      ['list select', { entity_type: 'works', query: 'attention', select: ['volume.id'] }],
      ['slice.field', { entity_type: 'works', id: 'W2741809807', slice: { field: 'volume.id' } }],
    ] as const)(
      'surfaces volume retirement guidance for %s on both surfaces',
      async (_label, args) => {
        const { urls } = await wireRealService((url) =>
          url.searchParams.get('select') === 'volume,_probe'
            ? new Response(JSON.stringify(VOLUME_RETIRED_400), { status: 400 })
            : new Response(JSON.stringify(VOLUME_ID_400), { status: 400 }),
        );

        const result = await runToolContract(searchEntitiesTool, args as never);

        expect(result.isError).toBe(true);
        expect(urls).toHaveLength(2);
        expect(urls[1]?.searchParams.get('select')).toBe('volume,_probe');
        // The probe repeats the rejected request's path, so a lookup's stays free. (gh #167)
        const path = 'id' in args ? '/works/W2741809807' : '/works';
        expect(urls.map((url) => url.pathname)).toEqual([path, path]);
        expect(urls[1]?.searchParams.get('per_page')).toBe('id' in args ? null : '1');
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            message: VOLUME_RETIRED_400.message,
            data: {
              reason: 'upstream_invalid_params_other',
              upstreamError: VOLUME_RETIRED_400.error,
              upstreamMessage: VOLUME_RETIRED_400.message,
            },
          },
        });
        expect(textOf(result)).toContain('parent_works');
        expect(textOf(result)).toContain('upstream_invalid_params_other');
        expect(textOf(result)).not.toContain('Did you mean:');
      },
    );

    it('keeps upstream_invalid_params for non-retired dotted foo.bar and reports no widening', async () => {
      const { reportSelect } = await import('@/services/openalex/openalex-service.js');
      expect(reportSelect('works', ['volume.id', 'foo.bar'])).toEqual({
        splits: [],
        widenings: [],
      });

      const FOO_BAR_400 = {
        error: 'Invalid query parameters error.',
        message: `foo.bar is not a valid select field. Valid fields for select are: ${'id, doi, title, '.repeat(35)}created_date.`,
      };
      const FOO_400 = {
        error: 'Invalid query parameters error.',
        message: 'foo is not a valid select field. Valid fields for select are: id, doi, title.',
      };
      await wireRealService((url) =>
        url.searchParams.get('select') === 'foo,_probe'
          ? new Response(JSON.stringify(FOO_400), { status: 400 })
          : new Response(JSON.stringify(FOO_BAR_400), { status: 400 }),
      );

      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W2741809807',
        select: ['foo.bar'],
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringMatching(/^foo\.bar is not a valid select field\./),
          data: { reason: 'upstream_invalid_params' },
        },
      });
      expect(textOf(result)).toContain('foo.bar is not a valid select field.');
      expect(textOf(result)).toContain('upstream_invalid_params');
    });
  });

  /**
   * A form client submits `""` for a text field left empty. `seed: ""` is no seed and a blank or
   * whitespace-only `sort` is no sort, everywhere the handler reads them: the sample checks, the
   * request, the echo, and the `id` notice. A whitespace-only seed is one OpenAlex accepts, so it
   * stays a seed. The real service runs over a stubbed `fetch`, so the queries are the ones sent.
   */
  describe('blank seed and sort (gh #170)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const SAMPLE_QUERY = 'select=id%2Cdisplay_name&per_page=2&sample=5';
    const POPULATION_QUERY = 'select=id%2Cdisplay_name&per_page=1&cursor=*';
    const records = [
      { id: 'https://openalex.org/W1', display_name: 'One' },
      { id: 'https://openalex.org/W2', display_name: 'Two' },
    ];

    /** One call through the real service: the query strings sent, sorted, and both surfaces. */
    async function call(args: Record<string, unknown>) {
      const queries: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown) => {
          const url = new URL(String(input));
          queries.push(queryOf(url));
          return Response.json(
            url.pathname === '/works'
              ? { meta: { count: 900, per_page: 2, next_cursor: null }, results: records }
              : records[0],
          );
        }),
      );
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockSearch.mockImplementation((...params: unknown[]) =>
        service.search(...(params as [SearchParams, Context])),
      );
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        select: ['id'],
        ...args,
      } as never);
      const structured = result.structuredContent as { echo?: string; notice?: string };
      return {
        result,
        queries: queries.sort(),
        echo: structured.echo,
        notice: structured.notice,
        text: textOf(result),
      };
    }

    it.each([
      ['seed "" and page 1', { page: 1, seed: '' }, `${SAMPLE_QUERY}&page=1`],
      ['page 1 and no seed', { page: 1 }, `${SAMPLE_QUERY}&page=1`],
      ['seed "" and no page', { seed: '' }, SAMPLE_QUERY],
    ])('returns the first page of an unseeded sample for %s', async (_label, args, sampleQuery) => {
      const { result, queries, echo, notice, text } = await call({
        sample: 5,
        per_page: 2,
        ...args,
      });

      expect(result.isError).toBeFalsy();
      expect(queries).toEqual([POPULATION_QUERY, sampleQuery]);
      expect(echo).toBe('entity_type=works | sample=5');
      expect(notice).toContain('only its first page is returned. Pass a `seed` to fix the draw');
      expect(notice).not.toContain('the same `seed`');
      expect(quotedNotice(text).quoted).toBe(notice);
      expect(text).toContain('**Query:** `entity_type=works | sample=5`');
    });

    it('rejects page 2 of a sample whose seed is "" before any request', async () => {
      const { result, queries, text } = await call({ sample: 5, per_page: 2, page: 2, seed: '' });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'sample_page_without_seed' },
        },
      });
      expect(text).toContain('sample_page_without_seed');
      expect(queries).toEqual([]);
    });

    it('returns the plain list for seed "" with no sample', async () => {
      const { result, queries, echo, notice } = await call({ per_page: 2, seed: '' });

      expect(result.isError).toBeFalsy();
      expect(queries).toEqual(['select=id%2Cdisplay_name&per_page=2&cursor=*']);
      expect(echo).toBe('entity_type=works');
      expect(notice).toBeUndefined();
    });

    it.each([
      ['seed ""', { seed: '' }],
      ['sort ""', { sort: '' }],
      ['a whitespace-only sort', { sort: ' \t' }],
    ])('names nothing as ignored on an id lookup with %s', async (_label, args) => {
      const { result, queries, notice, text } = await call({ id: 'W1', ...args });

      expect(result.isError).toBeFalsy();
      expect(queries).toEqual(['select=id%2Cdisplay_name']);
      expect(notice).toBeUndefined();
      expect(text).not.toContain('takes precedence');
    });

    it('sends and echoes a whitespace-only seed, which pages a sample', async () => {
      const { result, queries, echo, notice } = await call({
        sample: 5,
        per_page: 2,
        page: 2,
        seed: ' ',
      });

      expect(result.isError).toBeFalsy();
      expect(queries).toEqual([POPULATION_QUERY, `${SAMPLE_QUERY}&seed=+&page=2`]);
      expect(echo).toBe('entity_type=works | sample=5 | seed=" "');
      expect(notice).toContain('continue with `page: 3` and the same `seed`');
    });

    it.each(['', '  ', '\t\n'])('echoes no sort for sort %j, as none is sent', async (sort) => {
      const { result, queries, echo, text } = await call({ per_page: 2, sort });

      expect(result.isError).toBeFalsy();
      expect(queries).toEqual(['select=id%2Cdisplay_name&per_page=2&cursor=*']);
      expect(echo).toBe('entity_type=works');
      expect(text).not.toContain('sort=');
    });

    it('echoes a padded sort as written beside the one it sends', async () => {
      const { queries, echo } = await call({ per_page: 2, sort: ' -cited_by_count ' });

      expect(queries).toEqual([
        'sort=cited_by_count%3Adesc&select=id%2Cdisplay_name&per_page=2&cursor=*',
      ]);
      expect(echo).toBe('entity_type=works | sort=" -cited_by_count "');
    });

    it('documents a blank seed as no seed, and seed as needed from page 2', () => {
      const { page, seed } = searchEntitiesTool.input.shape;
      expect(seed.description).toContain('An empty string is read as no seed');
      expect(page.description).toContain('`page` 2 and up of a sample requires `seed`');
      const entry = searchEntitiesTool.errors?.find((e) => e.reason === 'sample_page_without_seed');
      expect(entry?.when).toContain('`page` 2 or higher');
    });
  });

  describe('blank optional enums (gh #162)', () => {
    it('reads search_mode: "" and corpus: "" as unset/default, matching omitted inputs with no notice', async () => {
      mockSearch.mockResolvedValue(sampleResult);

      const omitted = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'crispr',
      });
      const omittedParams = (mockSearch.mock.calls as unknown[][])[0]?.[0];

      mockSearch.mockClear();
      blankEnumMetrics.add.mockClear();
      const blank = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        query: 'crispr',
        search_mode: '' as never,
        corpus: '' as never,
      });

      expect(blank.isError).toBeFalsy();
      expect((mockSearch.mock.calls as unknown[][])[0]?.[0]).toEqual(omittedParams);
      expect(blank.structuredContent).toEqual(omitted.structuredContent);
      expect(textOf(blank)).toBe(textOf(omitted));
      expect((blank.structuredContent as { notice?: string }).notice).toBeUndefined();
      expect(blankEnumMetrics.add).toHaveBeenCalledTimes(2);
      expect(blankEnumMetrics.add).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'openalex_search_entities',
        'openalex.optional_enum.field': 'search_mode',
      });
      expect(blankEnumMetrics.add).toHaveBeenCalledWith(1, {
        'mcp.tool.name': 'openalex_search_entities',
        'openalex.optional_enum.field': 'corpus',
      });
    });

    it('does not fail works_only_input on authors when corpus is ""', async () => {
      mockSearch.mockResolvedValue(sampleResult);
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'authors',
        query: 'Einstein',
        corpus: '' as never,
      });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'authors', corpus: undefined }),
        expect.anything(),
      );
      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    it('emits no id-precedence ignored-params notice for id + corpus: "" + search_mode: ""', async () => {
      mockSearch.mockResolvedValue({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [{ id: 'https://openalex.org/W2741809807', display_name: 'Work' }],
      });
      const result = await runToolContract(searchEntitiesTool, {
        entity_type: 'works',
        id: 'W2741809807',
        corpus: '' as never,
        search_mode: '' as never,
      });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
      expect(textOf(result)).not.toContain('takes precedence');
    });

    it('rejects search_mode: "" and corpus: "" when OPENALEX_BLANK_OPTIONAL_ENUM=false', async () => {
      mockConfig.blankOptionalEnum = false;
      for (const args of [
        { entity_type: 'works', search_mode: '' },
        { entity_type: 'works', corpus: '' },
      ]) {
        const result = await runToolContract(searchEntitiesTool, args as never);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            message: expect.stringContaining('Invalid option'),
            data: { reason: 'invalid_arguments' },
          },
        });
      }
    });
  });
});
