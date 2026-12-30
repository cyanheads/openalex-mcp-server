/**
 * @fileoverview Tests for openalex_get_citation_graph tool.
 * @module mcp-server/tools/definitions/citation-graph.tool.test
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { invalidParams, JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext as createCoreMockContext,
  getEnrichment,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { renderEntityRecord } from '@/mcp-server/tools/render-entity-record.js';
import type { EntityRecord, SearchParams, SearchResult } from '@/services/openalex/types.js';
import {
  answerFor,
  expectCountryGroupRecoveries,
  expectFilterPreflightFailure,
  expectUnknownCollectionFailure,
  FILTER_PREFLIGHT_CASES,
  UNKNOWN_COLLECTION,
} from '../../../helpers/filter-preflight.js';
import {
  nodeTypes,
  nonAutolinks,
  renderedText as readMarkdown,
} from '../../../helpers/markdown.js';
import {
  contentTextBytes,
  defaultWork,
  slimAuthorship,
  utf8Bytes,
  workWithAuthorships,
} from '../../../helpers/openalex-records.js';
import { REFERENCE_LIST, UNMATCHED_POSITIONS } from '../../../helpers/reference-list.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';
import { queryOf, quotedNotice, textOf } from '../../../helpers/tool-result.js';

const mockSearch = vi.fn<() => Promise<SearchResult>>();

/** The real service, in place of `mockSearch`, while a test runs under `useStubbedOpenAlex()`. */
const stubbed: { service?: unknown } = vi.hoisted(() => ({}));

/**
 * Only the service accessor is faked. `normalizeId` stays real, so the seed cases can check
 * the path segment the seed lookup will actually request.
 */
vi.mock('@/services/openalex/openalex-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/openalex/openalex-service.js')>();
  return {
    ...actual,
    getOpenAlexService: () => stubbed.service ?? { search: mockSearch },
  };
});

const { normalizeId } = await import('@/services/openalex/openalex-service.js');

const { getCitationGraphTool } = await import(
  '@/mcp-server/tools/definitions/citation-graph.tool.js'
);

const { searchEntitiesTool } = await import(
  '@/mcp-server/tools/definitions/search-entities.tool.js'
);

const createMockContext = (options?: Parameters<typeof createCoreMockContext>[0]) =>
  createCoreMockContext({ ...options, errors: getCitationGraphTool.errors });

/** An answer's JSON body, or what makes the answer from the request's own signal. */
type StubbedAnswer = object | ((signal?: AbortSignal | null) => Response | Promise<Response>);

interface SentRequest {
  init: RequestInit | undefined;
  url: URL;
}

/**
 * Run the tool on the real service over a stubbed `fetch`, which `respond` answers; a request it
 * has no answer for fails the test's call. Returns the requests, filled in as they are sent.
 */
async function useStubbedOpenAlex(
  respond: (url: URL, init: RequestInit | undefined) => StubbedAnswer | undefined,
): Promise<SentRequest[]> {
  const requests: SentRequest[] = [];
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ init, url });
    const answer = respond(url, init);
    if (answer === undefined) throw new Error(`unmocked fetch: ${url.href}`);
    return typeof answer === 'function' ? answer(init?.signal) : Response.json(answer);
  });
  const actual = await vi.importActual<typeof import('@/services/openalex/openalex-service.js')>(
    '@/services/openalex/openalex-service.js',
  );
  actual.initOpenAlexService();
  stubbed.service = actual.getOpenAlexService();
  onTestFinished(() => {
    stubbed.service = undefined;
    vi.unstubAllGlobals();
  });
  return requests;
}

/**
 * Seed-lookup response factory — every handler call now starts with a `/works/{id}`
 * singleton lookup before walking the graph, so each test queues one resolved
 * lookup response per seed before the actual graph search response.
 */
function lookupResponse(workId: string): SearchResult {
  return {
    meta: { count: 1, per_page: 1, next_cursor: null },
    results: [{ id: `https://openalex.org/${workId}`, display_name: '' }],
  };
}

/**
 * What the seed lookup selects: the ID it confirms, the seed's own tally for each walk that has
 * one, and its retraction and pull status. (gh #154)
 */
const SEED_SELECT = [
  'id',
  'cited_by_count',
  'referenced_works_count',
  'reviewed_by_count',
  'is_retracted',
  'is_pulled',
  'pull_notice_works',
];

describe('getCitationGraphTool', () => {
  it('clamps an oversized page and joins the empty-result notice on both surfaces', async () => {
    mockSearch
      .mockResolvedValueOnce(lookupResponse('W1'))
      .mockResolvedValueOnce({ meta: { count: 0, per_page: 100, next_cursor: null }, results: [] });
    const result = await runToolContract(getCitationGraphTool, {
      seed_id: 'W1',
      direction: 'cites',
      per_page: 150,
    });
    expect(result.isError).toBeFalsy();
    expect(mockSearch).toHaveBeenLastCalledWith(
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
    expect(text).toContain('No edges');
  });

  beforeEach(() => {
    // Reset, not clear: a test that rejects before the service drops once-values it queued.
    vi.resetAllMocks();
  });

  const sampleResult: SearchResult = {
    meta: { count: 3, per_page: 25, next_cursor: null },
    results: [
      {
        id: 'https://openalex.org/W1',
        display_name: 'First citing work',
        publication_year: 2024,
        cited_by_count: 5,
      },
      {
        id: 'https://openalex.org/W2',
        display_name: 'Second citing work',
        publication_year: 2023,
        cited_by_count: 12,
      },
      {
        id: 'https://openalex.org/W3',
        display_name: 'Third citing work',
        publication_year: 2022,
        cited_by_count: 1,
      },
    ],
  };

  it('merges direction into filters and searches works', async () => {
    mockSearch
      .mockResolvedValueOnce(lookupResponse('W2741809807'))
      .mockResolvedValueOnce(sampleResult);
    const ctx = createMockContext();
    const input = getCitationGraphTool.input.parse({
      seed_id: 'W2741809807',
      direction: 'cites',
    });

    await getCitationGraphTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        entityType: 'works',
        filters: { cites: 'W2741809807' },
        perPage: 25,
      }),
      ctx,
    );
  });

  it('resolves a DOI seed_id to a W-ID via a singleton lookup before filtering', async () => {
    const ctx = createMockContext();
    mockSearch
      .mockResolvedValueOnce(lookupResponse('W2741809807'))
      .mockResolvedValueOnce(sampleResult);

    const input = getCitationGraphTool.input.parse({
      seed_id: '10.1038/nature12373',
      direction: 'cited_by',
    });

    await getCitationGraphTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledTimes(2);
    expect(mockSearch).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        entityType: 'works',
        id: '10.1038/nature12373',
        select: SEED_SELECT,
      }),
      ctx,
    );
    expect(mockSearch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ filters: { cited_by: 'W2741809807' } }),
      ctx,
    );
  });

  /**
   * The seed lookup runs `seed_id` through the same service path a direct `id` lookup uses,
   * so an uppercase scheme or a PubMed URL used to 404 here and surface as `entity_not_found`.
   */
  it.each([
    ['an uppercase scheme', 'PMID:16344476', 'pmid:16344476'],
    ['a PubMed URL', 'https://pubmed.ncbi.nlm.nih.gov/16344476', 'pmid:16344476'],
  ])('resolves a seed_id carrying %s (gh #66)', async (_label, seedId, normalized) => {
    mockSearch
      .mockResolvedValueOnce(lookupResponse('W2041112550'))
      .mockResolvedValueOnce(sampleResult);
    const ctx = createMockContext();
    const input = getCitationGraphTool.input.parse({ seed_id: seedId, direction: 'cited_by' });

    const result = await getCitationGraphTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ entityType: 'works', id: seedId, select: SEED_SELECT }),
      ctx,
    );
    expect(normalizeId(seedId)).toBe(normalized);
    expect(mockSearch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ filters: { cited_by: 'W2041112550' } }),
      ctx,
    );
    expect(result.results).toHaveLength(3);
  });

  it('validates the seed even when seed_id is already a W-ID (gh #20)', async () => {
    mockSearch
      .mockResolvedValueOnce(lookupResponse('W2741809807'))
      .mockResolvedValueOnce(sampleResult);
    const ctx = createMockContext();
    const input = getCitationGraphTool.input.parse({
      seed_id: 'W2741809807',
      direction: 'cites',
    });

    await getCitationGraphTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledTimes(2);
    expect(mockSearch).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ entityType: 'works', id: 'W2741809807', select: SEED_SELECT }),
      ctx,
    );
  });

  it('propagates NotFound when the seed does not exist (gh #20)', async () => {
    const notFoundError = new McpError(JsonRpcErrorCode.NotFound, 'Entity not found at /works/W9', {
      reason: 'entity_not_found',
    });
    mockSearch.mockRejectedValueOnce(notFoundError);
    const ctx = createMockContext();
    const input = getCitationGraphTool.input.parse({
      seed_id: 'W9999999999999',
      direction: 'cites',
    });

    await expect(getCitationGraphTool.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'entity_not_found' },
    });
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it('fails with entity_not_found when the seed lookup returns no usable record', async () => {
    mockSearch.mockResolvedValueOnce({
      meta: { count: 0, per_page: 1, next_cursor: null },
      results: [],
    });
    const result = await runToolContract(getCitationGraphTool, {
      seed_id: 'W9999999999999',
      direction: 'cites',
    });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'entity_not_found', recovery: expect.anything() },
      },
    });
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it('strips the URL prefix when seed_id is a full OpenAlex work URL', async () => {
    mockSearch
      .mockResolvedValueOnce(lookupResponse('W2741809807'))
      .mockResolvedValueOnce(sampleResult);
    const ctx = createMockContext();
    const input = getCitationGraphTool.input.parse({
      seed_id: 'https://openalex.org/W2741809807',
      direction: 'cites',
    });

    await getCitationGraphTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ filters: { cites: 'W2741809807' } }),
      ctx,
    );
  });

  it('preserves caller filters alongside the direction filter', async () => {
    mockSearch
      .mockResolvedValueOnce(lookupResponse('W2741809807'))
      .mockResolvedValueOnce(sampleResult);
    const ctx = createMockContext();
    const input = getCitationGraphTool.input.parse({
      seed_id: 'W2741809807',
      direction: 'related_to',
      filters: { publication_year: '>2020', is_oa: 'true' },
    });

    await getCitationGraphTool.handler(input, ctx);

    expect(mockSearch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        filters: {
          publication_year: '>2020',
          is_oa: 'true',
          related_to: 'W2741809807',
        },
      }),
      ctx,
    );
  });

  describe('enrichment', () => {
    it('populates echo and totalCount on success', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(sampleResult);
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
      });

      await getCitationGraphTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(3);
      expect(enrichment.echo).toContain('seed_id="W2741809807"');
      expect(enrichment.echo).toContain('direction=cites');
      expect(enrichment.notice).toBeUndefined();
    });

    it('sets notice when no edges are returned', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'related_to',
      });

      await getCitationGraphTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(0);
      expect(enrichment.notice).toMatch(/No edges/i);
    });

    it('does not set notice when edges are present', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(sampleResult);
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
      });

      await getCitationGraphTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('carries the budget reading the service writes through to structuredContent', () => {
      // A graph walk bills two upstream requests (the seed lookup and the page); the service
      // sums them into one reading. structuredContent is output.extend(enrichment), which
      // silently strips any field the tool did not declare.
      const budget = { costUsd: 0.001, remainingUsd: 0.0685, resetsInSeconds: 5558 };
      const structured = getCitationGraphTool.output
        .extend(getCitationGraphTool.enrichment!)
        .parse({ ...sampleResult, echo: 'seed_id=W2741809807', totalCount: 3, budget });

      expect(structured.budget).toEqual(budget);
      expect(getCitationGraphTool.enrichmentTrailer?.budget?.render?.(budget)).toContain(
        '$0.0685 left today',
      );
    });
  });

  describe('reserved filter keys (gh #21)', () => {
    for (const reservedKey of ['cites', 'cited_by', 'related_to'] as const) {
      it(`rejects ${reservedKey} in filters with ValidationError before hitting upstream`, async () => {
        const ctx = createMockContext({ errors: getCitationGraphTool.errors });
        const input = getCitationGraphTool.input.parse({
          seed_id: 'W2741809807',
          direction: 'cites',
          filters: { [reservedKey]: 'W12345' },
        });

        await expect(getCitationGraphTool.handler(input, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'reserved_filter_key', reservedKey, direction: 'cites' },
        });
        expect(mockSearch).not.toHaveBeenCalled();
      });
    }

    /**
     * The guard read the raw key, so `cited_works` passed it, aliased to `cites` in the service,
     * collided with the direction's own value, and lost — the caller's filter vanished instead
     * of being rejected the way a literal `cites` key already was. (gh #70)
     */
    it.each(['cites', 'cited_by', 'related_to'] as const)(
      'rejects cited_works, which aliases onto a reserved key, with direction %s (gh #70)',
      async (direction) => {
        const ctx = createMockContext({ errors: getCitationGraphTool.errors });
        const input = getCitationGraphTool.input.parse({
          seed_id: 'W2741809807',
          direction,
          filters: { cited_works: 'W12345' },
        });

        await expect(getCitationGraphTool.handler(input, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'reserved_filter_key', reservedKey: 'cited_works', direction },
        });
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it('names the upstream key the alias resolves to in the rejection (gh #70)', async () => {
      const ctx = createMockContext({ errors: getCitationGraphTool.errors });
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
        filters: { cited_works: 'W12345' },
      });

      await expect(getCitationGraphTool.handler(input, ctx)).rejects.toMatchObject({
        message: expect.stringContaining('cites'),
      });
    });

    it('leaves an alias that resolves to a non-reserved key alone (gh #70)', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(sampleResult);
      const ctx = createMockContext({ errors: getCitationGraphTool.errors });
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
        filters: { year: '2020' },
      });

      await getCitationGraphTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ filters: { year: '2020', cites: 'W2741809807' } }),
        ctx,
      );
    });

    it('still allows non-reserved filter keys alongside direction', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(sampleResult);
      const ctx = createMockContext({ errors: getCitationGraphTool.errors });
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
        filters: { publication_year: '>2020' },
      });

      await expect(getCitationGraphTool.handler(input, ctx)).resolves.toBeDefined();
    });
  });

  describe('upstream 400 recovery (gh #43)', () => {
    it('carries the sort-requires-search reason and recovery from the service', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockRejectedValueOnce(
        invalidParams('Must include a search query in order to sort by relevance_score.', {
          reason: 'upstream_sort_requires_search',
        }),
      );

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'cites',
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
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockRejectedValueOnce(
        invalidParams('Invalid cursor value provided.', {
          reason: 'upstream_invalid_params_other',
        }),
      );

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'cites',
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

    /**
     * `select` reaches OpenAlex as written, so a misspelled field is a rejected field name too.
     * The real service reads OpenAlex's own 400 body, so the reason the recovery is keyed on is
     * the one a real rejection classifies to.
     */
    it('points a rejected select field at the select field list', async () => {
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        if (url.hostname !== 'api.openalex.org') {
          return Promise.reject(new Error(`unmocked fetch: ${url.href}`));
        }
        if (url.pathname === '/works/W2741809807') {
          return Promise.resolve(
            Response.json({ id: 'https://openalex.org/W2741809807', display_name: 'Seed' }),
          );
        }
        return Promise.resolve(
          Response.json(
            {
              error: 'Invalid query parameters error.',
              message:
                'totally_made_up_field is not a valid select field. Valid fields for select are: id, doi, title, display_name.',
            },
            { status: 400, statusText: 'Bad Request' },
          ),
        );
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

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'cites',
        select: ['totally_made_up_field'],
      }).finally(() => vi.unstubAllGlobals());

      const graphUrl = new URL(String(fetchMock.mock.calls.at(-1)?.[0]));
      expect(graphUrl.pathname).toBe('/works');
      expect(graphUrl.searchParams.get('select')).toBe('id,display_name,totally_made_up_field');
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'upstream_invalid_params',
            recovery: {
              hint: expect.stringContaining('openalex_describe_fields("works", "select")'),
            },
          },
        },
      });
      const entry = getCitationGraphTool.errors?.find(
        (e) => e.reason === 'upstream_invalid_params',
      );
      expect(entry?.when).toMatch(/\bselect\b/);
    });

    it('points an invalid-ID-value 400 at openalex_resolve_name (gh #49)', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockRejectedValueOnce(
        invalidParams("'Albert' is not a valid OpenAlex ID.", {
          reason: 'upstream_invalid_id_value',
        }),
      );

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'cites',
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
        const entry = getCitationGraphTool.errors?.find((e) => e.reason === reason);
        expect(entry, `${reason} missing from the contract`).toBeDefined();
        expect(entry?.code, `${reason} declares the wrong code`).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
      }
    });

    it('declares the budget entry non-retryable and the throttle entry retryable (gh #54)', () => {
      const budget = getCitationGraphTool.errors?.find(
        (e) => e.reason === 'upstream_budget_exhausted',
      );
      const throttle = getCitationGraphTool.errors?.find((e) => e.reason === 'rate_limited');
      expect(budget?.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(budget?.retryable).toBe(false);
      expect(throttle?.retryable).toBe(true);
    });
  });

  /**
   * A wildcard OpenAlex refuses in a `.search` filter reaches the caller under its own reason
   * with this tool's recovery, through the real service against a verbatim upstream body
   * (2026-11-10): the seed lookup succeeds and the graph page is refused. The classification
   * table lives in the service suite. (gh #134)
   */
  describe('wildcard 400s through the real service (gh #134)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const REQUIRES_EXACT =
      'Wildcards (* or ?) require the exact (no-stem) field. "title.search" is stemmed, so the literal text before the wildcard is removed when the work is indexed and the search returns wrong results. Use "title.search.exact" instead, e.g. title.search.exact:microplastic*.';
    const PREFIX_TOO_SHORT =
      'A * wildcard needs at least 3 leading characters: "A*". Add characters before the *, e.g. abc*.';

    it.each([
      ['upstream_wildcard_requires_exact', 'microplastic*', REQUIRES_EXACT],
      ['upstream_wildcard_prefix_too_short', 'A*', PREFIX_TOO_SHORT],
    ])('%s carries its declared recovery on both surfaces', async (reason, value, message) => {
      const declared = getCitationGraphTool.errors?.find((e) => e.reason === reason);
      expect(declared, `${reason} missing from the contract`).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        thrownBy: 'service',
      });
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        if (url.hostname !== 'api.openalex.org') {
          return Promise.reject(new Error(`unmocked fetch: ${url.href}`));
        }
        if (url.pathname === '/works/W2741809807') {
          return Promise.resolve(
            Response.json({ id: 'https://openalex.org/W2741809807', display_name: 'Seed' }),
          );
        }
        return Promise.resolve(
          Response.json({ error: 'Invalid query parameters error.', message }, { status: 400 }),
        );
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

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'cites',
        filters: { 'title.search': value },
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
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

  /**
   * Identifier and URL fields skip provider-text normalization and come back byte-identical to
   * upstream, so the `results` description cannot call every text value decoded. (gh #94)
   */
  it('describes identifier and URL fields as returned exactly as OpenAlex stores them', () => {
    expect(getCitationGraphTool.output.shape.results.description ?? '').toMatch(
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
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(untitledPage);
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
      });

      const parsed = getCitationGraphTool.output.parse(
        await getCitationGraphTool.handler(input, ctx),
      );

      expect(parsed.results).toHaveLength(2);
      expect(parsed.results[0]).toMatchObject({ id: 'W4235673932', display_name: null });
    });

    it('renders an untitled record under its ID', () => {
      const blocks = getCitationGraphTool.format?.(untitledPage) ?? [];
      const output = (blocks[0] as { type: 'text'; text: string }).text;
      expect(output).toContain('### W4235673932');
      expect(output).toContain('### A Titled Paper');
    });
  });

  describe('multi-key sort (gh #52)', () => {
    it('forwards a comma-separated sort to the service verbatim', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
        sort: '-publication_year,cited_by_count',
      });

      await getCitationGraphTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ sort: '-publication_year,cited_by_count' }),
        ctx,
      );
    });

    it('documents per-key descending prefixes on the sort parameter', () => {
      const description = getCitationGraphTool.input.shape.sort.description ?? '';
      expect(description).toMatch(/comma-separate/i);
      expect(description).toContain('-publication_year,cited_by_count');
    });

    /**
     * A walk carries no search unless a `.search` filter adds one, so OpenAlex serves it in its
     * default works order: citation percentile, then citation count. A lower-percentile work can
     * follow with more citations, so the default is no `cited_by_count` order either. (gh #174)
     */
    it('names the order OpenAlex serves a walk in when sort is omitted (gh #174)', () => {
      const description = getCitationGraphTool.input.shape.sort.description ?? '';
      expect(description).toContain(
        'Omitted, OpenAlex orders the works by citation percentile (`cited_by_percentile_year.max`), then `cited_by_count`, both descending; with a `*.search` filter, by relevance to it. Pass "-cited_by_count" for a strict most-cited order.',
      );
      expect(description).not.toContain('Default is');
      expect(searchEntitiesTool.input.shape.sort.description).toContain(
        '"-relevance_score" (default when query present)',
      );
    });
  });

  /**
   * The seed lookup is a `/works/{id}` singleton call, and OpenAlex indexes PMCIDs, so a PMCID
   * seed resolves like any other work identifier. A PMCID OpenAlex does not hold is an ordinary
   * miss: the contract's generic `entity_not_found` recovery reaches both client surfaces. The
   * miss runs the real service against a stubbed 404, so the case fails if the service writes a
   * recovery of its own for the scheme.
   */
  describe('PMCID seeds (gh #67)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const pmcSeeds: [label: string, seedId: string][] = [
      ['a bare PMCID', 'PMC3084216'],
      ['a PMC URL', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/'],
      ['a legacy PMC URL', 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216/'],
    ];

    it.each(pmcSeeds)('forwards %s to the seed lookup as pmcid:PMC…', async (_label, seedId) => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2041112550'))
        .mockResolvedValueOnce(sampleResult);
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({ seed_id: seedId, direction: 'cited_by' });

      await getCitationGraphTool.handler(input, ctx);

      expect(mockSearch).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ entityType: 'works', id: seedId, select: SEED_SELECT }),
        ctx,
      );
      expect(normalizeId(seedId)).toBe('pmcid:PMC3084216');
    });

    it.each(pmcSeeds)(
      'carries the generic not-found recovery on both client surfaces for %s',
      async (_label, seedId) => {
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
        const recovery = getCitationGraphTool.errors?.find(
          (entry) => entry.reason === 'entity_not_found',
        )?.recovery;

        const result = await runToolContract(getCitationGraphTool, {
          seed_id: seedId,
          direction: 'cited_by',
        });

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

    it('lists PMCID as a working seed_id form', () => {
      const contractRecovery =
        getCitationGraphTool.errors?.find((entry) => entry.reason === 'entity_not_found')
          ?.recovery ?? '';
      expect(contractRecovery).toContain('DOI, PMID, PMCID, or arXiv ID');
      expect(contractRecovery).not.toMatch(/indexes no PMCIDs|convert a PMCID/i);

      const description = getCitationGraphTool.input.shape.seed_id.description ?? '';
      expect(description).toContain(
        'PMCID ("PMC1234567" or a PubMed Central URL such as "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/")',
      );
      expect(description).not.toMatch(/indexes no PMCIDs|resolves nothing/i);
    });
  });

  /**
   * These run the real service against a routed `fetch`, so the URL parse, the type check, and
   * the `id` filter rewrite are the ones that ship; only `api.openalex.org` paths a case lists
   * answer. (gh #99)
   */
  describe('OpenAlex URL seeds and cross-type seeds (gh #99)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const seedRecord = { id: 'https://openalex.org/W3002222772', display_name: 'Seed' };
    const edgePage = {
      meta: { count: 1, per_page: 25, next_cursor: null },
      results: [{ id: 'https://openalex.org/W1', display_name: 'An Edge' }],
    };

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

    const graphFilter = (fetchMock: { mock: { calls: unknown[][] } }) =>
      new URL(String(fetchMock.mock.calls.at(-1)?.[0])).searchParams.get('filter');

    it('walks from a record-page seed URL as its bare work ID', async () => {
      const fetchMock = await useRealService({
        '/works/W3002222772': seedRecord,
        '/works': edgePage,
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'https://openalex.org/works/W3002222772',
        direction: 'cited_by',
      });

      expect(result.isError).toBeFalsy();
      expect(graphFilter(fetchMock)).toBe('cited_by:W3002222772');
      expect(result.structuredContent).toMatchObject({
        results: [{ id: 'https://openalex.org/W1', display_name: 'An Edge' }],
      });
    });

    it('rewrites an id filter of mixed ID spellings to openalex, value unchanged', async () => {
      const fetchMock = await useRealService({
        '/works/W3002222772': seedRecord,
        '/works': edgePage,
      });
      const ids = 'W2741809807|https://api.openalex.org/works/W3002222772';

      await runToolContract(getCitationGraphTool, {
        seed_id: 'W3002222772',
        direction: 'cites',
        filters: { id: ids },
      });

      expect(graphFilter(fetchMock)).toBe(`openalex:${ids},cites:W3002222772`);
    });

    it('fails an author URL seed as id_type_mismatch before any request', async () => {
      const fetchMock = await useRealService({});

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'https://openalex.org/authors/A5023888391',
        direction: 'cited_by',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'id_type_mismatch',
            recovery: { hint: expect.stringContaining('seed_id') },
          },
        },
      });
      const text = (result.content ?? [])
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      expect(text).toContain('author ID');
      expect(text).toContain('id_type_mismatch');
    });

    it('fails a seed with a .. segment as id_dot_segment before any request (gh #109)', async () => {
      const fetchMock = await useRealService({});

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: '../authors/A5023888391',
        direction: 'cited_by',
      });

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
      const text = (result.content ?? [])
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      expect(text).toContain('id_dot_segment');
    });

    it('declares id_type_mismatch as a service-thrown ValidationError', () => {
      const entry = getCitationGraphTool.errors?.find((e) => e.reason === 'id_type_mismatch');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it('documents the OpenAlex URL forms seed_id accepts', () => {
      const description = getCitationGraphTool.input.shape.seed_id.description ?? '';
      expect(description).toContain('https://openalex.org/works/W2741809807');
    });

    /**
     * `author_list` is derived in the service the graph page shares with the search tool, so the
     * graph returns it the same way: in place of `authorships`, with a 100-entry list flagged as
     * possibly capped and continued by a slice on `author_list`. (gh #102)
     */
    it('returns author_list in place of authorships on both surfaces (gh #102)', async () => {
      const capped = workWithAuthorships(1, 100, slimAuthorship);
      const fetchMock = await useRealService({
        '/works/W3002222772': seedRecord,
        '/works': {
          meta: { count: 2, per_page: 25, next_cursor: null },
          results: [capped, workWithAuthorships(2, 2, slimAuthorship)],
        },
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W3002222772',
        direction: 'cites',
        select: ['author_list'],
      });

      expect(result.isError).toBeFalsy();
      const graphUrl = new URL(String(fetchMock.mock.calls.at(-1)?.[0]));
      expect(graphUrl.searchParams.get('select')).toBe('id,display_name,authorships');
      const structured = result.structuredContent as {
        results: EntityRecord[];
        windows?: { field: string; possibly_capped: boolean; next: unknown }[];
      };
      expect(structured.results.map((r) => Object.keys(r))).toEqual([
        ['id', 'display_name', 'author_list'],
        ['id', 'display_name', 'author_list'],
      ]);
      expect(structured.results[1]?.author_list).toEqual([
        { id: 'https://openalex.org/A9000000', display_name: 'Author 0', orcid: null },
        { id: 'https://openalex.org/A9000001', display_name: 'Author 1', orcid: null },
      ]);
      expect(structured.windows).toEqual([
        expect.objectContaining({
          field: 'author_list',
          possibly_capped: true,
          next: {
            tool: 'openalex_search_entities',
            arguments: {
              entity_type: 'works',
              id: 'W3000000001',
              slice: { field: 'author_list', offset: 100 },
            },
          },
        }),
      ]);
      const text = (result.content ?? [])
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      expect(text).toContain('**Author List:**');
      expect(text).toContain(
        '- [1] id: https://openalex.org/A9000001, display_name: Author 1, orcid: —',
      );
      expect(text).toContain('**Window:** W3000000001 `author_list`');
      expect(text).not.toContain('Authorships');
      expect(getCitationGraphTool.input.shape.select.description).toContain(
        '`author_list` returns each author',
      );
    });
  });

  /**
   * The filter path is shared by every filter-taking tool; this proves the tool reaches it with
   * the caller's filters and that the graph request carries what the service built, as sent. The
   * value table itself lives in the service suite.
   */
  describe('filters on the wire through the real service (gh #107, #101)', () => {
    it.each(['title.search', 'abstract.search.exact', 'type'])(
      'rejects an unmatched quote on %s before the seed lookup',
      async (key) => {
        const { result, fetchMock } = await run({ [key]: 'graph "neural' });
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
        expect(textOf(result)).toContain('unmatched_quote_in_filter_value');
        expect(textOf(result)).toContain('Pair');
      },
    );
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function run(filters: Record<string, string>) {
      const routes: Record<string, unknown> = {
        '/works/W3002222772': { id: 'https://openalex.org/W3002222772', display_name: 'Seed' },
        '/works': { meta: { count: 0, per_page: 25, next_cursor: null }, results: [] },
      };
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        const body = url.hostname === 'api.openalex.org' ? routes[url.pathname] : undefined;
        return body === undefined
          ? Promise.reject(new Error(`unmocked fetch: ${url.href}`))
          : Promise.resolve(answerFor(url, body));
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

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W3002222772',
        direction: 'cites',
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
      expect(sentFilter()).toBe(
        'filter=authorships.institutions.country_code%3ADE+US%2Ccites%3AW3002222772',
      );
    });

    it('sends a comma in a .search.exact value quoted rather than refusing it (gh #113)', async () => {
      const { result, sentFilter } = await run({ 'title.search.exact': 'cats, dogs' });
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=title.search.exact%3A%22cats%2C+dogs%22%2Ccites%3AW3002222772',
      );
    });

    it('sends a comma in a raw_affiliation_strings value quoted rather than refusing it (gh #115)', async () => {
      const { result, sentFilter } = await run({
        raw_affiliation_strings: 'University of California, Berkeley',
      });
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=raw_affiliation_strings%3A%22University+of+California%2C+Berkeley%22%2Ccites%3AW3002222772',
      );
    });

    it('sends a multi-word name on an exact-match key as one quoted phrase (gh #115)', async () => {
      const { result, sentFilter } = await run({
        'awards.funder_display_name': 'National Science Foundation',
      });
      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=awards.funder_display_name%3A%22National+Science+Foundation%22%2Ccites%3AW3002222772',
      );
    });

    it('sends converted country and language values, echoing the caller spelling', async () => {
      const filters = { 'authorships.institutions.country_code': 'DEU+FRA', language: 'English' };
      const { result, sentFilter } = await run(filters);

      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=authorships.institutions.country_code%3ADE+FR%2Clanguage%3Aen%2Ccites%3AW3002222772',
      );
      const { echo } = result.structuredContent as { echo: string };
      expect(echo).toContain(JSON.stringify(filters));
      expect(textOf(result)).toContain(JSON.stringify(filters));
    });

    it('sends an OR of multi-word country and language names as codes', async () => {
      const { result, sentFilter } = await run({
        'authorships.institutions.country_code': 'South Korea|Japan',
        language: 'Scottish Gaelic|English',
      });

      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=authorships.institutions.country_code%3AKR%7CJP%2Clanguage%3Agd%7Cen%2Ccites%3AW3002222772',
      );
    });

    /** Before the seed lookup too: the graph search would refuse the value, so nothing is spent. */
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
      expect(textOf(result)).toContain('"Narnia" is not a country code');
      expect(textOf(result)).toContain('invalid_country_code');
    });

    it('fails a comma in a filter value before the seed lookup as well', async () => {
      const { fetchMock, result } = await run({ publication_year: '2020,2021' });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'comma_in_filter_value',
            recovery: {
              hint: expect.stringContaining('move a phrase that contains commas into a free-text'),
            },
          },
        },
      });
    });

    it('declares invalid_country_code as a service-thrown ValidationError', () => {
      const entry = getCitationGraphTool.errors?.find((e) => e.reason === 'invalid_country_code');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it.each(['col_LV29j8URoX', '!col_LV29j8URoX', 'col_LV29j8URoX|GB'])(
      'sends the country group %s as written (gh #189)',
      async (value) => {
        const { fetchMock, result } = await run({ 'authorships.institutions.country_code': value });
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls.at(-1)?.[0])).searchParams.get('filter')).toBe(
          `authorships.institutions.country_code:${value},cites:W3002222772`,
        );
      },
    );

    it('blames an unknown collection on the filter, after a seed that was found (gh #189)', async () => {
      const { fetchMock, result } = await run({
        'authorships.institutions.country_code': `${UNKNOWN_COLLECTION}|GB`,
      });
      expectUnknownCollectionFailure(result, getCitationGraphTool, (failed) =>
        readMarkdown(textOf(failed)),
      );
      expect(readMarkdown(textOf(result))).not.toContain('seed_id');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('lists the country groups in both recoveries that take one (gh #189)', () => {
      expectCountryGroupRecoveries(getCitationGraphTool);
    });

    /** Before the seed lookup too, as the country check is. (gh #107) */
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
      expect(readMarkdown(textOf(result))).toContain('mixes "|" (OR) with an AND operator');
      expect(readMarkdown(textOf(result))).toContain('mixed_and_or_in_filter_value');
    });

    it('declares mixed_and_or_in_filter_value as a service-thrown ValidationError', () => {
      const entry = getCitationGraphTool.errors?.find(
        (e) => e.reason === 'mixed_and_or_in_filter_value',
      );
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    /**
     * `direction` owns `cites`/`cited_by`/`related_to`, and the reserved-key guard reads the
     * filters object's keys. A filter whose value is sent as a quoted phrase and carries a double
     * quote of its own would otherwise reach the wire quoted, where OpenAlex ends the phrase at the
     * inner quote and reads the text after it as further clauses — a key the guard never saw. The
     * value is refused before any request, so no such clause reaches OpenAlex.
     */
    it('refuses a quoted-phrase filter value carrying a stray double quote before any request', async () => {
      const { fetchMock, result } = await run({
        'title.search.exact': 'cats", cites:W1, title.search:"dogs',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'quote_in_filter_value' },
        },
      });
      expect(textOf(result)).toContain('quote_in_filter_value');
    });

    it('declares quote_in_filter_value as a service-thrown ValidationError', () => {
      const entry = getCitationGraphTool.errors?.find((e) => e.reason === 'quote_in_filter_value');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it.each(FILTER_PREFLIGHT_CASES)(
      'fails $reason before any request, with its declared recovery (gh #178, #179)',
      async (testCase) => {
        const outcome = await run(testCase.filters);
        expectFilterPreflightFailure(outcome, getCitationGraphTool, testCase, (result) =>
          readMarkdown(textOf(result)),
        );
      },
    );

    /** The rewrite table lives in the service suite; these prove this tool reaches it. */
    describe('numeric ranges (gh #133)', () => {
      const RANGE_RECOVERY =
        'Write the bound as a non-negative decimal number: >=N, <=N, >N, <N, a..b, a.., or ..b, low bound first. "!" negates an exact value or a closed range a..b on every numeric field.';

      it('sends "<=2022" on publication_year as the hyphen range "-2022"', async () => {
        const { result, sentFilter } = await run({ publication_year: '<=2022' });
        expect(result.isError).toBeFalsy();
        expect(sentFilter()).toBe('filter=publication_year%3A-2022%2Ccites%3AW3002222772');
      });

      it('refuses a negated open range before the seed lookup', async () => {
        const { fetchMock, result } = await run({ publication_year: '!2020..' });
        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(mockSearch).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: expect.stringContaining('Filter "publication_year" value "!2020.."'),
            data: { reason: 'invalid_range_in_filter_value', recovery: { hint: RANGE_RECOVERY } },
          },
        });
        const text = readMarkdown(textOf(result));
        expect(text).toContain('Filter "publication_year" value "!2020.."');
        expect(text).toContain(RANGE_RECOVERY);
        expect(text).toContain('invalid_range_in_filter_value');
      });

      it('declares invalid_range_in_filter_value as a service-thrown ValidationError', () => {
        const entry = getCitationGraphTool.errors?.find(
          (e) => e.reason === 'invalid_range_in_filter_value',
        );
        expect(entry).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          thrownBy: 'service',
        });
      });
    });
  });

  /**
   * A zero-edge page on a cursor continuation is a finished traversal, not a seed with no
   * neighbours — the verify-the-seed advice there points at a walk that already returned
   * every edge it had. (gh #74)
   */
  describe('exhausted pages (gh #74)', () => {
    const renderedText = (blocks: { type: string; text?: string }[] | undefined) =>
      (blocks ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

    /** Terminal cursor page: nonzero edge count, empty results, null cursor. */
    const terminalCursorPage: SearchResult = {
      meta: { count: 3, per_page: 2, next_cursor: null },
      results: [],
    };

    it('replaces the broadening advice on a cursor continuation, on both surfaces', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(terminalCursorPage);

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'cites',
        per_page: 2,
        cursor: 'second-page',
      });

      expect(result.isError).toBeFalsy();
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('Pagination exhausted');
      expect(notice).not.toContain('No edges for');
      const rendered = renderedText(result.content);
      expect(rendered).toContain('Pagination exhausted');
      expect(rendered).not.toContain('No edges for');
    });

    it('leaves echo, totalCount, and meta.count untouched on the exhausted branch', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(terminalCursorPage);
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'cites',
        per_page: 2,
        cursor: 'second-page',
      });

      const output = await getCitationGraphTool.handler(input, ctx);

      expect(output.meta.count).toBe(3);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(3);
      expect(enrichment.echo).toContain('seed_id="W2741809807"');
    });

    it('keeps the broadening advice on a first call with no cursor', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });
      const ctx = createMockContext();
      const input = getCitationGraphTool.input.parse({
        seed_id: 'W2741809807',
        direction: 'related_to',
      });

      await getCitationGraphTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('No edges for');
      expect(notice).not.toContain('Pagination exhausted');
    });

    it('keeps the broadening advice on a first page opened with cursor "*"', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'related_to',
        cursor: '*',
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      for (const surface of [notice, renderedText(result.content)]) {
        expect(surface).toContain('No edges for');
        expect(surface).not.toContain('Pagination exhausted');
      }
    });

    it('describes meta.per_page as the requested page size, not the record count', () => {
      const description = getCitationGraphTool.output.shape.meta.shape.per_page.description ?? '';
      expect(description).toMatch(/request/i);
      expect(description).not.toBe('Records on this page.');
    });

    it('names the exactly-full final page in the meta.next_cursor description (gh #126)', () => {
      const description =
        getCitationGraphTool.output.shape.meta.shape.next_cursor.description ?? '';
      expect(description).toMatch(/exactly fills `per_page`/);
      expect(description).toMatch(/empty page/);
    });
  });

  /**
   * A notice is authored Markdown: the framework quotes it into `content[]` and escapes nothing,
   * so the empty-page notices escape the echo they repeat — `seed_id` included, since a `#…`
   * suffix on it still resolves. Both surfaces carry the same string and the caller's text reads
   * back as sent; the `echo` field itself stays raw. (gh #127)
   */
  describe('caller text in notices (gh #127)', () => {
    const hostile = {
      seed_id: 'W2741809807#[x](https://evil.test) _e_ <b>t</b>',
      filters: { publication_year: '1900', 'title.search': '*b* `c` ~d~' },
      sort: '-cited_by_count `x`',
    };
    const echo =
      'seed_id="W2741809807#[x](https://evil.test) _e_ <b>t</b>" | direction=cites | filters={"publication_year":"1900","title.search":"*b* `c` ~d~"} | sort="-cited_by_count `x`"';

    it.each([
      [
        'an empty first page',
        {},
        `No edges for ${echo}. Verify the seed_id with openalex_resolve_name, broaden filters, or try a different direction.`,
      ],
      [
        'an exhausted cursor page',
        { cursor: 'next-page' },
        `Pagination exhausted for ${echo} — the previous page held the last edge, so this one came back empty. Stop paging rather than broadening filters or changing direction.`,
      ],
    ] as const)('reads the echo back as sent on %s', async (_label, extra, expected) => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });

      const result = await runToolContract(getCitationGraphTool, {
        ...hostile,
        direction: 'cites',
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
      expect(structured.echo).toBe(echo);
      expect(readMarkdown(text)).toContain(`Query: ${echo}`);
    });
  });

  /**
   * A blank `cursor` is a form client's first call, not a continuation: the parameter's presence
   * must not report a seed with no edges as a walk past its last one. (gh #80, gh #199)
   */
  describe('blank cursor (gh #80)', () => {
    it('reads a blank cursor as the first page, whose empty result is no edges', async () => {
      const args = { seed_id: 'W2741809807', direction: 'cites', per_page: 2 } as const;
      const walk = (cursor?: string) => {
        mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
          meta: { count: 0, per_page: 2, next_cursor: null },
          results: [],
        });
        return runToolContract(getCitationGraphTool, {
          ...args,
          ...(cursor !== undefined && { cursor }),
        });
      };

      const first = await walk();
      const blank = await walk('');
      const later = await walk('IlsxMDBd');

      expect(blank.structuredContent).toEqual(first.structuredContent);
      expect(blank.content).toEqual(first.content);
      const notice = (result: typeof first) =>
        (result.structuredContent as { notice?: string }).notice;
      expect(notice(blank)).not.toContain('Pagination exhausted');
      expect(notice(later)).toContain('Pagination exhausted');
    });
  });

  /**
   * OpenAlex answers a merged-away seed ID with the work it was merged into, and walks the graph
   * page's filters past any merged-away ID they name, listing it in `meta.merged_ids`. The page
   * carries the pairs on both surfaces with no notice; the seed gets a notice naming both IDs,
   * ahead of the seed's status. (gh #155)
   */
  describe('merged IDs (gh #155)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const AUTHOR_PAIR = {
      id: 'https://openalex.org/A5107411446',
      merge_into_id: 'https://openalex.org/A5107863564',
    };
    const edge = { id: 'https://openalex.org/W1', display_name: 'An Edge' };
    const SEED_NOTICE =
      'The seed W4298487478 was merged into W83951533; the edges below are walked from W83951533.';

    it('carries the graph page’s merged_ids on both surfaces, with no notice', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
        meta: { count: 1, per_page: 25, next_cursor: null, merged_ids: [AUTHOR_PAIR] },
        results: [edge],
      });
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2741809807',
        direction: 'citations',
        filters: { 'authorships.author.id': 'A5107411446' },
      });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.meta).toEqual({
        count: 1,
        per_page: 25,
        next_cursor: null,
        merged_ids: [AUTHOR_PAIR],
      });
      expect(structured).not.toHaveProperty('notice');
      expect(textOf(result)).toContain(
        '**1 edge(s) — 25 per page**\n\n**Merged IDs:** https://openalex.org/A5107411446 merged into https://openalex.org/A5107863564\n\n### An Edge',
      );
    });

    it.each(['W4298487478', 'w4298487478', 'https://openalex.org/works/W4298487478'])(
      'notices seed %s answered by the work it was merged into',
      async (seedId) => {
        mockSearch.mockResolvedValueOnce(lookupResponse('W83951533')).mockResolvedValueOnce({
          meta: { count: 1, per_page: 25, next_cursor: null },
          results: [edge],
        });
        const result = await runToolContract(getCitationGraphTool, {
          seed_id: seedId,
          direction: 'references',
        });
        expect(result.isError).toBeFalsy();
        expect(mockSearch).toHaveBeenLastCalledWith(
          expect.objectContaining({ filters: { cited_by: 'W83951533' } }),
          expect.anything(),
        );
        const structured = result.structuredContent as { meta: unknown; notice?: string };
        expect(structured.notice).toBe(SEED_NOTICE);
        expect(structured.meta).toEqual({ count: 1, per_page: 25, next_cursor: null });
        expect(textOf(result)).toContain(`> ${SEED_NOTICE}`);
      },
    );

    it('leads the seed notices: merged, then the seed status, then the page’s', async () => {
      mockSearch
        .mockResolvedValueOnce({
          meta: { count: 1, per_page: 1, next_cursor: null },
          results: [
            {
              id: 'https://openalex.org/W83951533',
              display_name: '',
              is_retracted: true,
              is_pulled: true,
              pull_notice_works: [],
            },
          ],
        })
        .mockResolvedValueOnce({
          meta: { count: 0, per_page: 25, next_cursor: null },
          results: [],
        });
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W4298487478',
        direction: 'citations',
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      const status = 'OpenAlex marks the seed work W83951533 as retracted.';
      expect(notice.startsWith(`${SEED_NOTICE} ${status}`)).toBe(true);
      expect(notice.indexOf('No edges')).toBeGreaterThan(notice.indexOf(status));
    });

    it.each([
      ['the same ID in lower case', 'w2741809807'],
      ['the same ID as a record-page URL', 'https://openalex.org/works/W2741809807'],
      ['a DOI', '10.1038/nature12373'],
      ['a PMID', '12345678'],
    ])('adds no notice for a seed given as %s', async (_label, seedId) => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W2741809807')).mockResolvedValueOnce({
        meta: { count: 1, per_page: 25, next_cursor: null },
        results: [edge],
      });
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: seedId,
        direction: 'citations',
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(textOf(result)).not.toContain('merged');
    });

    it('walks a merged seed from its survivor through the real service', async () => {
      const urls: URL[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((input: unknown) => {
          const url = new URL(String(input));
          urls.push(url);
          const body =
            url.pathname === '/works/W4298487478'
              ? { id: 'https://openalex.org/W83951533', display_name: 'Survivor' }
              : url.pathname === '/works'
                ? { meta: { count: 1, per_page: 25 }, results: [edge] }
                : undefined;
          return body === undefined
            ? Promise.reject(new Error(`unmocked fetch: ${url.href}`))
            : Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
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

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W4298487478',
        direction: 'references',
      });
      expect(result.isError).toBeFalsy();
      expect(urls.at(-1)?.searchParams.get('filter')).toBe('cited_by:W83951533');
      expect(result.structuredContent).toMatchObject({ notice: SEED_NOTICE });
    });
  });

  /**
   * OpenAlex stops a slow walk after 5 seconds and answers with the edges it had found by then. The
   * notices that read such a page as the whole walk give way to one saying it is partial; those
   * about the request, the seed, or one record stay, and a complete walk is unchanged. (gh #186)
   */
  describe('timed-out walks (gh #186)', () => {
    const PARTIAL =
      'OpenAlex stopped this query after 5 seconds, so the count and the records are partial: they hold only what it had found by then and can differ on the next call. A null `next_cursor` or a short page is not the end of the matches.';
    const NARROW = `${PARTIAL} To let OpenAlex finish, narrow the request with \`filters\`.`;
    const LINE =
      '**Timed out:** true — OpenAlex stopped this query after 5 seconds, so this answer is partial.';
    const edge: EntityRecord = { id: 'https://openalex.org/W1', display_name: 'An Edge' };

    interface WalkPage {
      count?: number;
      next_cursor?: string;
      results?: EntityRecord[];
      /** Fields of the seed record beside its ID. */
      seed?: Record<string, unknown>;
    }

    async function walk(
      timedOut: boolean,
      args: Record<string, unknown>,
      { count = 130, results = [edge], next_cursor, seed }: WalkPage = {},
    ) {
      mockSearch
        .mockResolvedValueOnce({
          meta: { count: 1, per_page: 1, next_cursor: null },
          results: [{ id: 'https://openalex.org/W2626778328', display_name: '', ...seed }],
        })
        .mockResolvedValueOnce({
          meta: {
            count,
            per_page: 25,
            next_cursor: next_cursor ?? null,
            ...(timedOut && { timed_out: true }),
          },
          results,
        });
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W2626778328',
        direction: 'citations',
        ...args,
      } as never);
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        meta: Record<string, unknown>;
        notice?: string;
      };
      return { structured, notice: structured.notice, text: textOf(result) };
    }

    it.each<[string, Record<string, unknown>, WalkPage, string]>([
      [
        'the gap between the walk and the seed’s own tally',
        {},
        { seed: { cited_by_count: 6500 } },
        'The seed work W2626778328 records 6,500 citing works (`cited_by_count`), more than the 130 this walk matches.',
      ],
      [
        'no edges, and the advice to verify the seed',
        {},
        { count: 0, results: [] },
        'No edges for seed_id="W2626778328" | direction=citations (cites). Verify the seed_id with openalex_resolve_name, broaden filters, or try a different direction.',
      ],
      [
        'the end of the walk',
        { cursor: 'c2' },
        { results: [] },
        'Pagination exhausted for seed_id="W2626778328" | direction=citations (cites) — the previous page held the last edge, so this one came back empty. Stop paging rather than broadening filters or changing direction.',
      ],
    ])('replaces %s', async (_label, args, page, complete) => {
      const whole = await walk(false, args, page);
      expect(whole.notice?.startsWith(complete)).toBe(true);
      expect(whole.structured.meta).not.toHaveProperty('timed_out');
      expect(whole.text).not.toContain('Timed out');

      const partial = await walk(true, args, page);
      expect(partial.notice).toBe(NARROW);
      expect(partial.structured.meta.timed_out).toBe(true);
      expect(partial.text).toContain(LINE);
      expect(quotedNotice(partial.text).quoted).toBe(NARROW);
    });

    it('returns next_cursor as OpenAlex sent it', async () => {
      const { structured, text } = await walk(true, {}, { next_cursor: 'c2' });
      expect(structured.meta).toEqual({
        count: 130,
        per_page: 25,
        next_cursor: 'c2',
        timed_out: true,
      });
      expect(text).toContain('next cursor: `c2`');
    });

    it('names the full-text filter the caller sent in its advice', async () => {
      const { notice } = await walk(true, {
        filters: { 'fulltext.search.exact': '"publ* hous*" OR "soci* hous*"' },
      });
      expect(notice).toBe(
        `${PARTIAL} To let OpenAlex finish, use fewer wildcards, or search titles and abstracts only, with a \`title_and_abstract.search.exact\` filter in place of \`fulltext.search.exact\`; a heavy search can need both. A long \`OR\` list can also be split into separate calls and their records combined.`,
      );
    });

    it('keeps the notices about the request, the seed, and one record', async () => {
      const { notice } = await walk(
        true,
        { per_page: 500, filters: { is_oa: true }, select: ['authorships.author'] },
        { results: [workWithAuthorships(1, 100)], seed: { is_retracted: true } },
      );
      const kept = [
        'per_page 500 exceeds the maximum of 100; using per_page 100.',
        'is_oa',
        'OpenAlex marks the seed work W2626778328 as retracted.',
        'authorships.author',
        NARROW,
        '1 record(s) carry exactly 100 authorships or author_list entries',
      ];
      let from = 0;
      for (const sentence of kept) {
        const at = notice?.indexOf(sentence, from) ?? -1;
        expect(at, sentence).toBeGreaterThanOrEqual(from);
        from = at + sentence.length;
      }
    });
  });

  describe('format', () => {
    const text = (result: Awaited<ReturnType<typeof getCitationGraphTool.handler>>): string => {
      const blocks = getCitationGraphTool.format?.(result) ?? [];
      expect(blocks[0]).toHaveProperty('type', 'text');
      return (blocks[0] as { type: 'text'; text: string }).text;
    };

    it('renders results with id and display_name', () => {
      const output = text({
        meta: { ...sampleResult.meta },
        results: sampleResult.results,
      });
      expect(output).toContain('First citing work');
      expect(output).toContain('https://openalex.org/W1');
      expect(output).toContain('3 edge(s) — 25 per page');
    });

    it('surfaces next_cursor when present', () => {
      const output = text({
        meta: {
          count: 100,
          per_page: 25,
          next_cursor: 'next-page-cursor',
        },
        results: sampleResult.results,
      });
      expect(output).toContain('next-page-cursor');
    });

    it('returns count header when results are empty', () => {
      const output = text({
        meta: {
          count: 0,
          per_page: 25,
          next_cursor: null,
        },
        results: [],
      });
      expect(output).toContain('0 edge(s) — 25 per page');
    });
  });

  /**
   * Characterization: a graph page with nothing to disclose comes back as its records alone —
   * same records, same text — and never carries the `omitted` or `over_budget` fields the removed
   * response budget once added. (gh #72, #73, #131)
   */
  describe('pages with nothing to disclose', () => {
    it('returns a 25-record default page byte-for-byte as rendered today', async () => {
      const page: SearchResult = {
        meta: { count: 500, per_page: 25, next_cursor: 'cursor-2' },
        results: Array.from({ length: 25 }, (_, n) => defaultWork(n)),
      };
      mockSearch.mockResolvedValueOnce(lookupResponse('W1858542512')).mockResolvedValueOnce(page);

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W1858542512',
        direction: 'cites',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.results).toEqual(page.results);
      expect(structured.notice).toBeUndefined();
      for (const key of ['omitted', 'windows', 'over_budget']) {
        expect(structured).not.toHaveProperty(key);
      }
      const expected = [
        '**500 edge(s) — 25 per page** — next cursor: `cursor-2`',
        ...page.results.flatMap((record) => renderEntityRecord(record)),
      ].join('\n');
      expect(result.content[0]).toEqual({ type: 'text', text: expected });
    });

    it('returns a list record with 99 authorships whole and unflagged', async () => {
      const record = workWithAuthorships(1, 99, slimAuthorship);
      mockSearch.mockResolvedValueOnce(lookupResponse('W1858542512')).mockResolvedValueOnce({
        meta: { count: 1, per_page: 25, next_cursor: null },
        results: [record],
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W1858542512',
        direction: 'cites',
        select: ['authorships'],
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.results).toEqual([record]);
      expect(structured.notice).toBeUndefined();
      for (const key of ['omitted', 'windows', 'over_budget']) {
        expect(structured).not.toHaveProperty(key);
      }
    });

    it('keeps the empty-page notice as the only notice on a page with no edges', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W1858542512')).mockResolvedValueOnce({
        meta: { count: 0, per_page: 25, next_cursor: null },
        results: [],
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W1858542512',
        direction: 'related_to',
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.notice).toBe(
        'No edges for seed_id="W1858542512" | direction=related_to. Verify the seed_id with openalex_resolve_name, broaden filters, or try a different direction.',
      );
      expect(result.content[0]).toEqual({ type: 'text', text: '**0 edge(s) — 25 per page**' });
    });
  });

  /**
   * Whole graph pages (gh #131), the response ceiling's wiring, and the 100-authorship cap
   * disclosure (gh #73). The ceiling itself is tabled in `record-page.test.ts`; the service fake
   * writes the `budget` enrichment the real service writes.
   */
  describe('record pages (gh #73, #131)', () => {
    const SEED = 'W1858542512';
    const SPEND = {
      costUsd: 0.30000000000000004,
      remainingUsd: 12345.678901234567,
      resetsInSeconds: 86399.99999999999,
      prepaidRemainingUsd: 98765.43210987654,
    };
    const bare = (id: string) => id.replace('https://openalex.org/', '');
    const textOf = (result: { content: { type: string; text?: string }[] }) =>
      result.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('');

    type Call = { tool: string; arguments: Record<string, unknown> };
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
        next: Call | null;
      }[];
    };

    /** Fake service: the seed lookup resolves `SEED`; the graph page is the first `per_page`. */
    function serve(records: EntityRecord[], nextCursor: string | null = 'cursor-2') {
      mockSearch.mockImplementation(async (...args: unknown[]) => {
        const [params, ctx] = args as [SearchParams, Context];
        ctx.enrich({ budget: SPEND });
        if (params.id) return lookupResponse(SEED);
        const perPage = params.perPage ?? 25;
        return {
          meta: { count: records.length, per_page: perPage, next_cursor: nextCursor },
          results: records.slice(0, perPage),
        };
      });
    }

    it('returns every work of a page past 64,000 bytes and continues it by cursor', async () => {
      const records = Array.from({ length: 25 }, (_, n) => workWithAuthorships(n, 8));
      serve(records);

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: SEED,
        direction: 'cites',
        select: ['authorships'],
      });

      expect(result.isError).toBeFalsy();
      expect(utf8Bytes(JSON.stringify(result.structuredContent))).toBeGreaterThan(64_000);
      expect(contentTextBytes(result.content)).toBeGreaterThan(64_000);
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual(records);
      expect(structured.meta).toEqual({ count: 25, per_page: 25, next_cursor: 'cursor-2' });
      expect(structured).not.toHaveProperty('omitted');
      expect(structured).not.toHaveProperty('windows');
      expect(structured.notice).toBeUndefined();
      expect(textOf(result)).toContain('next cursor: `cursor-2`');
    });

    it('returns a 2,932-author first work whole beside the rest', async () => {
      const records = [
        workWithAuthorships(1, 2932),
        workWithAuthorships(2, 3),
        workWithAuthorships(3, 3),
      ];
      serve(records);

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: SEED,
        direction: 'cites',
        select: ['authorships'],
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Structured;
      expect(structured.results).toEqual(records);
      expect(structured).not.toHaveProperty('windows');
      expect(textOf(result)).toContain('- [2931] author_position');
    });

    it('refuses a page over the ceiling, naming the per_page that fits, and that page fits', async () => {
      const records = Array.from({ length: 10 }, (_, n) => ({
        id: `https://openalex.org/W${n + 1}`,
        display_name: `Padded ${n + 1}`,
        note: 'x'.repeat(1_000_000),
      }));
      serve(records);

      const over = await runToolContract(getCitationGraphTool, {
        seed_id: SEED,
        direction: 'cites',
        select: ['note'],
        per_page: 10,
      });
      expect(over.isError).toBe(true);
      expect(over.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'response_too_large',
            largestFitting: { input: 'per_page', value: 7 },
            recovery: { hint: expect.stringContaining('Rerun with per_page 7') },
          },
        },
      });
      expect(JSON.stringify(over.content)).toContain('8,000,000-byte response ceiling');

      const rerun = await runToolContract(getCitationGraphTool, {
        seed_id: SEED,
        direction: 'cites',
        select: ['note'],
        per_page: 7,
      });
      expect(rerun.isError).toBeFalsy();
      expect((rerun.structuredContent as Structured).results).toEqual(records.slice(0, 7));
    });

    it('describes no response budget on either record tool', () => {
      for (const definition of [getCitationGraphTool, searchEntitiesTool]) {
        const surface = JSON.stringify([
          definition.description,
          z.toJSONSchema(definition.input),
          z.toJSONSchema(definition.output),
          z.toJSONSchema(z.object(definition.enrichment ?? {})),
        ]);
        expect(surface).not.toMatch(/64,000|response budget|over_budget|`omitted`/);
      }
    });

    it('flags a graph record with exactly 100 authorships on both surfaces, not one with 99', async () => {
      const capped = workWithAuthorships(1, 100, slimAuthorship);
      const complete = workWithAuthorships(2, 99, slimAuthorship);
      serve([capped, complete], null);

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: SEED,
        direction: 'cites',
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
      expect(structured.notice).toMatch(/exactly 100 authorships/);
      const text = textOf(result);
      expect(text).toContain(`**Window:** ${bare(capped.id)} \`authorships\``);
      expect(text).toMatch(/possibly capped/);
      expect(text).not.toContain(`**Window:** ${bare(complete.id)}`);
    });
  });

  /**
   * The graph shares the `select` seam and the service's projection with the search tool, where
   * both are tabled; these prove its wiring — what reaches the graph search, the notice beside
   * its own, the conversion log, and the refusal hint. (gh #135)
   */
  describe('select widening and comma-joined names (gh #135)', () => {
    const graphPage = (results: EntityRecord[]): SearchResult => ({
      meta: { count: results.length, per_page: 25, next_cursor: null },
      results,
    });
    const citing = { id: 'https://openalex.org/W9', display_name: 'Citing', open_access: {} };

    it('hands a select string to the graph search whole, with the split and widening disclosed', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2626778328'))
        .mockResolvedValueOnce(graphPage([citing]));
      const ctx = createMockContext();
      const log = vi.spyOn(ctx.log, 'info');
      await getCitationGraphTool.handler(
        getCitationGraphTool.input.parse({
          seed_id: 'W2626778328',
          direction: 'cites',
          select: 'doi, is_oa',
        }),
        ctx,
      );
      expect(mockSearch).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ select: ['doi, is_oa'] }),
        ctx,
      );
      expect(log).toHaveBeenCalledWith('Converted select string', {
        tool: 'openalex_get_citation_graph',
      });
      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('`doi, is_oa` → `doi`, `is_oa`');
      expect(notice).toContain('`is_oa` → `open_access`');
    });

    it('logs no conversion for a select array, and keeps the seed lookup to its own fields', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2626778328'))
        .mockResolvedValueOnce(graphPage([citing]));
      const ctx = createMockContext();
      const log = vi.spyOn(ctx.log, 'info');
      await getCitationGraphTool.handler(
        getCitationGraphTool.input.parse({
          seed_id: 'W2626778328',
          direction: 'cites',
          select: ['doi'],
        }),
        ctx,
      );
      expect(mockSearch).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ select: SEED_SELECT }),
        ctx,
      );
      expect(log.mock.calls.map(([message]) => message)).not.toContain('Converted select string');
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('joins the widening to the per_page clamp and the empty-page notice', async () => {
      mockSearch.mockResolvedValueOnce(lookupResponse('W1')).mockResolvedValueOnce({
        meta: { count: 0, per_page: 100, next_cursor: null },
        results: [],
      });
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W1',
        direction: 'cites',
        select: ['primary_location.source.display_name'],
        per_page: 150,
      });
      const { notice } = result.structuredContent as { notice: string };
      expect(notice).toContain('using per_page 100.');
      expect(notice).toContain('`primary_location.source.display_name` → `primary_location`');
      expect(notice).toContain('No edges');
      expect(notice.indexOf('using per_page')).toBeLessThan(notice.indexOf('primary_location'));
      expect(notice.indexOf('primary_location')).toBeLessThan(notice.indexOf('No edges'));
    });

    it('names the widened parent in a response_too_large hint', async () => {
      const wide = (n: number): EntityRecord => ({
        id: `https://openalex.org/W${n}`,
        display_name: `Wide ${n}`,
        open_access: { note: 'x'.repeat(3_000_000) },
      });
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W1'))
        .mockResolvedValueOnce(graphPage([wide(2), wide(3), wide(4)]));
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'W1',
        direction: 'cites',
        select: ['is_oa'],
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'response_too_large',
            largestFitting: { input: 'per_page', value: 2 },
            recovery: { hint: expect.stringContaining('top-level fields (`open_access`)') },
          },
        },
      });
    });
  });

  /**
   * `corpus`, `include_pulled`, and `include_parts` widen the graph page's default works view, and
   * a first unfiltered `cites`/`cited_by` page that matches fewer edges than the seed's own tally
   * says so. These run the real service over a routed `fetch`: `/works/<id>` answers with the seed
   * record, `/works` with the page. (gh #149)
   */
  describe('works view inputs and the count gap (gh #149)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const SEED = 'W3023830374';
    const edge = { id: 'https://openalex.org/W1', display_name: 'An Edge' };
    const pageOf = (count: number, results: Record<string, unknown>[] = [edge]) => ({
      meta: { count, per_page: 2, next_cursor: null },
      results,
    });
    /** The seed as OpenAlex holds it: 401 works cite it, it cites 95. */
    const seedRecord = {
      id: `https://openalex.org/${SEED}`,
      display_name: 'Seed',
      cited_by_count: 401,
      referenced_works_count: 95,
    };

    /** Route `mockSearch` to the real service; return every URL `fetch` was asked for. */
    async function useRealService(
      seed: Record<string, unknown>,
      page: Record<string, unknown>,
    ): Promise<URL[]> {
      const urls: URL[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((input: unknown) => {
          const url = new URL(String(input));
          urls.push(url);
          const body = url.pathname.startsWith('/works/')
            ? seed
            : url.pathname === '/works'
              ? page
              : undefined;
          return body === undefined
            ? Promise.reject(new Error(`unmocked fetch: ${url.href}`))
            : Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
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
      return urls;
    }

    /** One walk: the seed and graph query strings, and both response surfaces. */
    async function walk(
      args: Record<string, unknown>,
      {
        seed = seedRecord,
        page = pageOf(93),
      }: { seed?: Record<string, unknown>; page?: object } = {},
    ) {
      const urls = await useRealService(seed, page as Record<string, unknown>);
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: SEED,
        select: ['id'],
        per_page: 2,
        ...args,
      } as never);
      const text = result.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      return {
        result,
        seedQuery: queryOf(urls.find((url) => url.pathname.startsWith('/works/'))),
        graphQuery: queryOf(urls.filter((url) => url.pathname === '/works').at(-1)),
        structured: result.structuredContent as Record<string, unknown>,
        text,
        notice: quotedNotice(text).quoted,
      };
    }

    const SEED_QUERY =
      'select=id%2Cdisplay_name%2Ccited_by_count%2Creferenced_works_count%2Creviewed_by_count%2Cis_retracted%2Cis_pulled%2Cpull_notice_works';

    describe('omitted: requests and surfaces are unchanged', () => {
      it('keeps a filtered, sorted cursor page byte-identical on the wire and both surfaces', async () => {
        const { seedQuery, graphQuery, structured, text, result } = await walk({
          direction: 'cites',
          filters: { publication_year: '2020' },
          sort: '-cited_by_count',
          cursor: 'next-page',
        });
        const echo = `seed_id="${SEED}" | direction=cites | filters={"publication_year":"2020"} | sort="-cited_by_count"`;

        expect(result.isError).toBeFalsy();
        expect(seedQuery).toBe(SEED_QUERY);
        expect(graphQuery).toBe(
          `filter=publication_year%3A2020%2Ccites%3A${SEED}&sort=cited_by_count%3Adesc&select=id%2Cdisplay_name&per_page=2&cursor=next-page`,
        );
        expect(structured).toEqual({ ...pageOf(93), echo, totalCount: 93 });
        expect(text).toContain(`**Query:** \`${echo}\``);
      });
    });

    /**
     * The echo names a sort only when one is sent: OpenAlex gets none for a blank one. (gh #170)
     */
    it.each([
      ['', '', ''],
      ['  ', '', ''],
      ['\t\n', '', ''],
      [' -cited_by_count ', ' | sort=" -cited_by_count "', '&sort=cited_by_count%3Adesc'],
    ])('echoes sort %j only when the graph request carries it', async (sort, echoed, sent) => {
      const { result, graphQuery, structured, text } = await walk({ direction: 'cites', sort });
      const echo = `seed_id="${SEED}" | direction=cites${echoed}`;

      expect(result.isError).toBeFalsy();
      expect(graphQuery).toBe(
        `filter=cites%3A${SEED}${sent}&select=id%2Cdisplay_name&per_page=2&cursor=*`,
      );
      expect(structured.echo).toBe(echo);
      expect(text).toContain(`**Query:** \`${echo}\``);
    });

    describe('forwarding', () => {
      it.each([
        [{ corpus: 'core' }, 'corpus=core', 'corpus=core'],
        [{ corpus: 'expansion' }, 'corpus=expansion', 'corpus=expansion'],
        [{ corpus: 'all' }, 'corpus=all', 'corpus=all'],
        [{ include_pulled: true }, 'include_pulled=true', 'include_pulled=true'],
        [{ include_pulled: false }, 'include_pulled=false', 'include_pulled=false'],
        [{ include_parts: true }, 'include_parts=true', 'include_parts=true'],
        [{ include_parts: false }, 'include_parts=false', 'include_parts=false'],
        [
          { corpus: 'all', include_pulled: true, include_parts: false },
          'corpus=all&include_pulled=true&include_parts=false',
          'corpus=all | include_pulled=true | include_parts=false',
        ],
      ])('sends %j on the graph page alone and echoes it', async (view, onWire, echoed) => {
        const { seedQuery, graphQuery, structured, text, result } = await walk(
          { direction: 'related_to', filters: { is_oa: 'true' }, ...view },
          { page: pageOf(1) },
        );
        const echo = `seed_id="${SEED}" | direction=related_to | filters={"is_oa":"true"} | ${echoed}`;

        expect(result.isError).toBeFalsy();
        // The seed lookup is a by-ID fetch, which answers under any view: it stays as it was.
        expect(seedQuery).toBe(SEED_QUERY);
        expect(graphQuery).toBe(
          `filter=is_oa%3Atrue%2Crelated_to%3A${SEED}&${onWire}&select=id%2Cdisplay_name&per_page=2&cursor=*`,
        );
        expect(structured.echo).toBe(echo);
        expect(text).toContain(`**Query:** \`${echo}\``);
      });

      it('sends the view again on a cursor page', async () => {
        const { graphQuery } = await walk({
          direction: 'cites',
          corpus: 'all',
          cursor: 'next-page',
        });
        expect(graphQuery).toBe(
          `filter=cites%3A${SEED}&corpus=all&select=id%2Cdisplay_name&per_page=2&cursor=next-page`,
        );
      });

      it.each([
        [{ corpus: 'bogus' }, 'corpus: Invalid option: expected one of "core"|"expansion"|"all"'],
        [{ include_pulled: 'maybe' }, 'include_pulled: Invalid input: expected boolean'],
        [{ include_parts: 1 }, 'include_parts: Invalid input: expected boolean'],
      ])('rejects %j before any request', async (view, issue) => {
        const result = await runToolContract(getCitationGraphTool, {
          seed_id: SEED,
          direction: 'cites',
          ...view,
        } as never);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
        const text = result.content.map((block) => (block.type === 'text' ? block.text : ''));
        expect(readMarkdown(text.join('\n'))).toContain(issue);
        expect(mockSearch).not.toHaveBeenCalled();
      });
    });

    describe('count gap', () => {
      const ALL_THREE =
        'Not yet widened here, each bringing back works the default view leaves out: `corpus: "all"` (expansion-corpus works), `include_pulled: true` (retracted, withdrawn, or removed works), and `include_parts: true` (components of other works).';
      const TALLY =
        "The seed's count is OpenAlex's own tally, which no view is guaranteed to match.";
      const references = (matched: string) =>
        `The seed work ${SEED} records 95 references (\`referenced_works_count\`), more than the ${matched} this walk matches.`;
      const citing = (matched: string) =>
        `The seed work ${SEED} records 401 citing works (\`cited_by_count\`), more than the ${matched} this walk matches.`;

      /**
       * One case per side of each condition: a first page (no `cursor`), no `filters`, a
       * `cites`/`cited_by` walk (aliases included), and the seed's tally above `meta.count`.
       */
      it.each([
        ['references by default', { direction: 'references' }, 93, references('93')],
        ['cited_by by default', { direction: 'cited_by' }, 93, references('93')],
        ['citations by default', { direction: 'citations' }, 397, citing('397')],
        ['cites by default', { direction: 'cites' }, 397, citing('397')],
        ['a tally one above the count', { direction: 'cites' }, 400, citing('400')],
        ['an empty first page', { direction: 'cites' }, 0, citing('0')],
      ])('fires on %s, on both surfaces', async (_label, args, matched, lead) => {
        const { structured, notice, result } = await walk(args, {
          page: pageOf(matched, matched === 0 ? [] : [edge]),
        });
        // An empty first page goes on to its own no-edges notice, so the gap notice leads.
        const expected = `${lead} ${ALL_THREE} ${TALLY}`;

        expect(result.isError).toBeFalsy();
        expect(String(structured.notice).startsWith(expected)).toBe(true);
        expect(notice.startsWith(expected)).toBe(true);
        expect(notice).toBe(structured.notice);
      });

      it.each([
        ['related_to', { direction: 'related_to' }, 1],
        ['a cursor page', { direction: 'references', cursor: 'next-page' }, 93],
        ['filters', { direction: 'references', filters: { is_oa: 'true' } }, 3],
        ['a count equal to the tally', { direction: 'references' }, 95],
        ['a count above the tally', { direction: 'cites' }, 405],
      ])('stays silent on %s', async (_label, args, matched) => {
        const { structured, text } = await walk(args, { page: pageOf(matched) });

        expect(structured.notice).toBeUndefined();
        expect(text).not.toContain('records');
      });

      it.each([
        ['no tally fields', { id: `https://openalex.org/${SEED}`, display_name: 'Seed' }],
        [
          'a tally that is not a number',
          { ...seedRecord, referenced_works_count: null, cited_by_count: '401' },
        ],
      ])('stays silent for a seed with %s', async (_label, seed) => {
        const { structured } = await walk({ direction: 'references' }, { seed });
        expect(structured.notice).toBeUndefined();
      });

      it('is absent under corpus "all" once the view matches the tally', async () => {
        const { graphQuery, structured } = await walk(
          { direction: 'references', corpus: 'all' },
          { page: pageOf(95) },
        );
        expect(graphQuery).toContain('corpus=all');
        expect(structured.notice).toBeUndefined();
      });

      it.each([
        [
          'include_pulled true',
          { include_pulled: true },
          'Not yet widened here, each bringing back works the default view leaves out: `corpus: "all"` (expansion-corpus works) and `include_parts: true` (components of other works).',
        ],
        [
          'corpus all and include_parts true',
          { corpus: 'all', include_parts: true },
          'Not yet widened here, each bringing back works the default view leaves out: `include_pulled: true` (retracted, withdrawn, or removed works).',
        ],
        ['include_pulled false', { include_pulled: false }, ALL_THREE],
        ['include_parts false', { include_parts: false }, ALL_THREE],
        ['corpus expansion', { corpus: 'expansion' }, ALL_THREE],
        ['corpus core', { corpus: 'core' }, ALL_THREE],
        [
          'all three widened',
          { corpus: 'all', include_pulled: true, include_parts: true },
          'Every works view input is already widened.',
        ],
      ])('names only the inputs not yet widened under %s', async (_label, view, widen) => {
        const { structured, notice } = await walk({ direction: 'references', ...view });
        const expected = `${references('93')} ${widen} ${TALLY}`;

        expect(structured.notice).toBe(expected);
        expect(notice).toBe(expected);
      });

      it('follows the seed-status notice and precedes the select and empty-page notices', async () => {
        const { structured, notice } = await walk(
          { direction: 'cites', select: ['is_oa'] },
          {
            seed: { ...seedRecord, is_retracted: true, is_pulled: false, pull_notice_works: [] },
            page: pageOf(0, []),
          },
        );
        const full = structured.notice as string;
        const order = [
          `OpenAlex marks the seed work ${SEED} as retracted.`,
          citing('0'),
          TALLY,
          '`is_oa` → `open_access`',
          'No edges for',
        ].map((part) => full.indexOf(part));

        expect(order.every((at) => at >= 0)).toBe(true);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(notice).toBe(full);
      });

      it('formats a large tally with digit grouping and reads back literally', async () => {
        const { structured, notice } = await walk(
          { direction: 'cites' },
          { seed: { ...seedRecord, cited_by_count: 1794 }, page: pageOf(1650) },
        );
        const expected = `The seed work ${SEED} records 1,794 citing works (\`cited_by_count\`), more than the 1,650 this walk matches. ${ALL_THREE} ${TALLY}`;

        expect(structured.notice).toBe(expected);
        expect(readMarkdown(notice)).toBe(
          `The seed work ${SEED} records 1,794 citing works (cited_by_count), more than the 1,650 this walk matches. Not yet widened here, each bringing back works the default view leaves out: corpus: "all" (expansion-corpus works), include_pulled: true (retracted, withdrawn, or removed works), and include_parts: true (components of other works). ${TALLY}`,
        );
      });
    });

    it('describes the view inputs, the cursor rule, and the count notice', () => {
      const { corpus, include_pulled, include_parts, cursor } = getCitationGraphTool.input.shape;
      expect(
        z.toJSONSchema(getCitationGraphTool.input, { io: 'input' }).properties?.corpus,
      ).toMatchObject({ enum: ['core', 'expansion', 'all'] });
      for (const field of [corpus, include_pulled, include_parts]) {
        expect(field.description).toMatch(/default view/);
        expect(field.description).toMatch(/cursor/);
      }
      expect(corpus.description).toMatch(/expansion/);
      expect(include_pulled.description).toMatch(/retracted, withdrawn, or removed/);
      expect(include_parts.description).toMatch(/components of other works/);
      expect(cursor.description).toMatch(/corpus/);
      const notice = getCitationGraphTool.enrichment?.notice.description ?? '';
      expect(notice).toMatch(/referenced_works_count/);
      expect(notice).toMatch(/cited_by_count/);
      const echo = getCitationGraphTool.enrichment?.echo.description ?? '';
      expect(echo).toMatch(/corpus/);
    });
  });

  /** Root-key aliases reach their targets exactly as the canonical keys do. (gh #138) */
  describe('input aliases (gh #138)', () => {
    /** Arguments as a client sends them: untyped, so the alias keys reach the framework's parse. */
    const call = (args: Record<string, unknown>) =>
      runToolContract(getCitationGraphTool, args as never);

    it('reads work_id as seed_id and limit as per_page', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2626778328'))
        .mockResolvedValueOnce(sampleResult);
      const result = await call({ work_id: 'W2626778328', direction: 'related_to', limit: 2 });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ id: 'W2626778328' }),
        expect.anything(),
      );
      expect(mockSearch).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          perPage: 2,
          filters: expect.objectContaining({ related_to: 'W2626778328' }),
        }),
        expect.anything(),
      );
    });

    it.each([
      [{ work_id: 'W1', seed_id: 'W1', direction: 'cites' }, 'work_id is an alias of seed_id'],
      [
        { seed_id: 'W1', direction: 'cites', limit: 5, per_page: 5 },
        'limit is an alias of per_page',
      ],
    ])('rejects an alias sent beside its target: %j', async (args, hint) => {
      const result = await call(args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(`${hint}; send one of them, not both.`);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('leaves entity unknown here, where no entity_type exists', async () => {
      const result = await call({ seed_id: 'W1', direction: 'cites', entity: 'works' });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('Unknown key entity');
      expect(mockSearch).not.toHaveBeenCalled();
    });
  });

  /**
   * An arXiv seed resolves through the real service, and the seed lookup and the graph page share
   * one 50-second call deadline. (gh #137)
   */
  describe('arXiv seeds and the call deadline (gh #137)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    const work = (id: string) =>
      Response.json({ id: `https://openalex.org/${id}`, display_name: id });
    const missing = () => new Response('<!doctype html><title>404</title>', { status: 404 });
    const graphPage = () =>
      Response.json({
        meta: { count: 1, per_page: 25, next_cursor: null },
        results: [defaultWork(9)],
      });
    const landingRow = (id: string) => ({
      id: `https://openalex.org/${id}`,
      locations: [
        {
          landing_page_url: 'https://arxiv.org/abs/2608.25542',
          source: { id: 'https://openalex.org/S4306400194' },
        },
      ],
    });

    /** A fetch that never settles on its own — only an abort of its signal ends it. */
    function hang(init: RequestInit | undefined): Promise<Response> {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }

    /** Route `mockSearch` to the real service over `answer`, a stub for every `fetch`. */
    async function useRealService(
      answer: (url: URL, init: RequestInit | undefined) => Promise<Response>,
    ) {
      const fetchMock = vi.fn((input: unknown, init?: RequestInit) =>
        answer(new URL(String(input)), init),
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
      return fetchMock;
    }

    it('walks the graph from an arXiv seed, naming the dropped version on both surfaces', async () => {
      const fetchMock = await useRealService(async (url) => {
        if (url.pathname === '/works/doi:10.48550/arXiv.1706.03762') return work('W2626778328');
        if (url.pathname === '/works') return graphPage();
        throw new Error(`unmocked fetch: ${url.pathname}`);
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'https://arxiv.org/pdf/1706.03762v7.pdf',
        direction: 'cites',
      });

      expect(result.isError).toBeFalsy();
      const graphUrl = new URL(String(fetchMock.mock.calls.at(-1)?.[0]));
      expect(graphUrl.searchParams.get('filter')).toBe('cites:W2626778328');
      const notice =
        'Version v7 was dropped from arXiv ID 1706.03762v7: OpenAlex keeps one work per arXiv paper, not one per version, so it was looked up as 1706.03762.';
      expect(result.structuredContent).toMatchObject({ notice });
      expect(textOf(result)).toContain(notice);
    });

    it('discloses the billed landing-page lookup a seed needed', async () => {
      await useRealService(async (url) => {
        if (url.pathname === '/works/doi:10.48550/arXiv.2608.25542') return missing();
        if (url.pathname === '/works' && url.searchParams.has('filter')) {
          return url.searchParams.get('filter')?.startsWith('locations.landing_page_url:')
            ? Response.json({ meta: { count: 1 }, results: [landingRow('W7204606861')] })
            : graphPage();
        }
        if (url.pathname === '/works/W7204606861') return work('W7204606861');
        throw new Error(`unmocked fetch: ${url.pathname}`);
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: '2608.25542',
        direction: 'cited_by',
      });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { notice: string }).notice).toContain(
        'found by its landing page',
      );
      expect(textOf(result)).toContain('($0.0001)');
    });

    it('passes the seed lookup the whole deadline and the graph page what it left', async () => {
      mockSearch
        .mockResolvedValueOnce(lookupResponse('W2741809807'))
        .mockResolvedValueOnce(sampleResult);

      await runToolContract(getCitationGraphTool, { seed_id: 'W2741809807', direction: 'cites' });

      const [seed, graph] = mockSearch.mock.calls.map(
        (call) => (call as unknown[])[0] as SearchParams,
      );
      expect(seed?.deadlineMs).toBe(50_000);
      expect(graph?.deadlineMs).toBeGreaterThan(0);
      expect(graph?.deadlineMs).toBeLessThanOrEqual(50_000);
    });

    it('settles a slow arXiv seed and a hung graph page within the 50 s call deadline', async () => {
      vi.useFakeTimers();
      let doiAttempts = 0;
      const fetchMock = await useRealService(async (url, init) => {
        // Two DOI attempts time out before the third answers 404 (~23 s); the landing page and the
        // refetch answer at once; the graph page never does. Its own retry budget (~33 s) would end
        // the call near 57 s — past the 50 s deadline and close to a client's 60 s wait.
        if (url.pathname === '/works/doi:10.48550/arXiv.2608.25542') {
          doiAttempts += 1;
          return doiAttempts < 3 ? hang(init) : missing();
        }
        if (url.searchParams.get('filter')?.startsWith('locations.landing_page_url:')) {
          return Response.json({ meta: { count: 1 }, results: [landingRow('W7204606861')] });
        }
        if (url.pathname === '/works/W7204606861') return work('W7204606861');
        if (url.pathname === '/works') return hang(init);
        throw new Error(`unmocked fetch: ${url.pathname}`);
      });
      const startedAt = Date.now();
      let settledAt = 0;

      const pending = runToolContract(getCitationGraphTool, {
        seed_id: '2608.25542',
        direction: 'cites',
      }).finally(() => {
        settledAt = Date.now();
      });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(doiAttempts).toBe(3);
      const graphAttempts = fetchMock.mock.calls.filter(([input]) =>
        new URL(String(input)).searchParams.get('filter')?.startsWith('cites:'),
      );
      expect(graphAttempts.length).toBeGreaterThan(0);
      expect(settledAt - startedAt).toBeLessThanOrEqual(50_000);
      // The seed took over 20 s, so the call deadline — not the graph page's own retry budget —
      // is what ended the call.
      expect(settledAt - startedAt).toBeGreaterThan(45_000);
      const entry = getCitationGraphTool.errors?.find((e) => e.reason === 'upstream_timeout');
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'upstream_timeout', path: '/works', recovery: { hint: entry?.recovery } },
        },
      });
    });

    it('fails an arXiv seed whose landing page several works hold as entity_not_found with the candidates', async () => {
      await useRealService(async (url) => {
        if (url.pathname === '/works/doi:10.48550/arXiv.2608.25542') return missing();
        if (url.pathname === '/works') {
          return Response.json({
            meta: { count: 2 },
            results: [landingRow('W1'), landingRow('W2')],
          });
        }
        throw new Error(`unmocked fetch: ${url.pathname}`);
      });

      const result = await runToolContract(getCitationGraphTool, {
        seed_id: 'arXiv:2608.25542',
        direction: 'cites',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'entity_not_found',
            candidates: ['W1', 'W2'],
            recovery: { hint: expect.stringContaining('data.candidates') },
          },
        },
      });
    });

    it('declares the arXiv misses in the entity_not_found entry', () => {
      const entry = getCitationGraphTool.errors?.find((e) => e.reason === 'entity_not_found');
      expect(entry?.when).toContain('data.fallbackFailedReason');
      expect(entry?.recovery).toContain('arXiv ID');
    });
  });

  /**
   * These run the real service over a routed `fetch`, so the seed lookup and the graph request
   * are the ones that ship and the seed record reaches the tool through the service's
   * normalization. `/works/<anything>` answers with the seed record, `/works` with the page.
   */
  describe('direction values and seed status through the real service (gh #148, #154)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const SEED = 'W2741809807';
    const edge = {
      id: 'https://openalex.org/W1',
      display_name: 'An Edge',
      doi: 'https://doi.org/10.1/x',
    };
    const onePage = { meta: { count: 1, per_page: 2, next_cursor: null }, results: [edge] };

    /** Route `mockSearch` to the real service; return every URL `fetch` was asked for. */
    async function useRealService(
      seed: Record<string, unknown> = { id: `https://openalex.org/${SEED}`, display_name: 'Seed' },
      page: Record<string, unknown> = onePage,
    ): Promise<URL[]> {
      const urls: URL[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((input: unknown) => {
          const url = new URL(String(input));
          urls.push(url);
          const body = url.pathname.startsWith('/works/')
            ? seed
            : url.pathname === '/works'
              ? page
              : undefined;
          return body === undefined
            ? Promise.reject(new Error(`unmocked fetch: ${url.href}`))
            : Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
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
      return urls;
    }

    /** One walk: the graph request's query string, and both response surfaces. */
    async function walk(
      direction: string,
      extra: Record<string, unknown> = {},
      seed?: Record<string, unknown>,
      page?: Record<string, unknown>,
    ) {
      const urls = await useRealService(seed, page);
      const result = await runToolContract(getCitationGraphTool, {
        seed_id: SEED,
        direction,
        select: ['doi'],
        per_page: 2,
        ...extra,
      } as never);
      return {
        result,
        urls,
        graphQuery: queryOf(urls.filter((url) => url.pathname === '/works').at(-1)),
        structured: result.structuredContent as Record<string, unknown>,
        text: result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      };
    }

    /** The one-edge page as `content[]` renders it with no notice, for `echo`. */
    const pageText = (echo: string) =>
      [
        '**1 edge(s) — 2 per page**',
        '',
        '### An Edge',
        '**ID:** https://openalex.org/W1',
        '**DOI:** https://doi.org/10.1/x',
        '',
        '',
        `**Query:** \`${echo}\``,
        '**Total Edges:** 1',
      ].join('\n');

    describe('direction values (gh #148)', () => {
      /** Characterization: each existing value as 0.11.2 sent and answered it. */
      it.each([
        ['cites', 'cites'],
        ['cited_by', 'cited_by'],
        ['related_to', 'related_to'],
      ])('keeps %s byte-identical on the wire and both surfaces', async (direction, filterKey) => {
        const { graphQuery, structured, text, result } = await walk(direction);

        expect(result.isError).toBeFalsy();
        expect(graphQuery).toBe(
          `filter=${filterKey}%3A${SEED}&select=id%2Cdisplay_name%2Cdoi&per_page=2&cursor=*`,
        );
        expect(structured).toEqual({
          meta: { count: 1, per_page: 2, next_cursor: null },
          results: [edge],
          echo: `seed_id="${SEED}" | direction=${direction}`,
          totalCount: 1,
        });
        expect(text).toBe(pageText(`seed_id="${SEED}" | direction=${direction}`));
      });

      it.each([
        ['citations', 'cites'],
        ['references', 'cited_by'],
      ])(
        'sends %s as the %s filter, naming that filter in the echo and nowhere else',
        async (direction, filterKey) => {
          const { graphQuery, structured, text, result } = await walk(direction);
          const echo = `seed_id="${SEED}" | direction=${direction} (${filterKey})`;

          expect(result.isError).toBeFalsy();
          expect(graphQuery).toBe(
            `filter=${filterKey}%3A${SEED}&select=id%2Cdisplay_name%2Cdoi&per_page=2&cursor=*`,
          );
          // No notice: an alias is a value of its own, not a repair.
          expect(structured).toEqual({
            meta: { count: 1, per_page: 2, next_cursor: null },
            results: [edge],
            echo,
            totalCount: 1,
          });
          expect(text).toBe(pageText(echo));
        },
      );

      it.each([
        ['citations', 'cites'],
        ['citations', 'cited_by'],
        ['citations', 'related_to'],
        ['citations', 'cited_works'],
        ['references', 'cites'],
        ['references', 'cited_by'],
        ['references', 'related_to'],
        ['references', 'cited_works'],
      ])(
        'under direction %s, rejects filters key %s as reserved_filter_key before any request',
        async (direction, reservedKey) => {
          const result = await runToolContract(getCitationGraphTool, {
            seed_id: SEED,
            direction,
            filters: { [reservedKey]: 'W1' },
          } as never);

          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              data: { reason: 'reserved_filter_key', reservedKey, direction },
            },
          });
          expect(mockSearch).not.toHaveBeenCalled();
        },
      );

      /** Neither is an OpenAlex filter key, so neither is the direction's to reserve. */
      it.each(['citations', 'references'])('leaves %s unreserved as a filters key', async (key) => {
        const { graphQuery, result } = await walk('cites', { filters: { [key]: 'W1' } });

        expect(result.isError).toBeFalsy();
        expect(graphQuery).toContain(`filter=${key}%3AW1%2Ccites%3A${SEED}`);
      });

      it('rejects a value outside the six before any request, listing them', async () => {
        const result = await runToolContract(getCitationGraphTool, {
          seed_id: SEED,
          direction: 'citing',
        } as never);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
        const text = result.content.map((block) => (block.type === 'text' ? block.text : ''));
        expect(readMarkdown(text.join('\n'))).toContain(
          'expected one of "citations"|"references"|"reviews"|"cites"|"cited_by"|"related_to"',
        );
        expect(mockSearch).not.toHaveBeenCalled();
      });

      it('advertises the self-describing values first, each old value as a synonym', () => {
        const { direction } = getCitationGraphTool.input.shape;
        expect(direction.options).toEqual([
          'citations',
          'references',
          'reviews',
          'cites',
          'cited_by',
          'related_to',
        ]);
        const field = direction.description ?? '';
        const tool = getCitationGraphTool.description;
        for (const text of [field, tool]) {
          expect(text.indexOf('citations')).toBeLessThan(text.indexOf('cites'));
          expect(text.indexOf('references')).toBeLessThan(text.indexOf('cited_by'));
          expect(text).toMatch(/synonym/);
        }
      });
    });

    describe('seed status (gh #154)', () => {
      it('asks the seed lookup for its counts and status, still a single by-ID request', async () => {
        const { urls, result } = await walk('cites');

        expect(result.isError).toBeFalsy();
        const seedRequests = urls.filter((url) => url.pathname === `/works/${SEED}`);
        expect(seedRequests).toHaveLength(1);
        expect(seedRequests[0]?.searchParams.get('select')).toBe(
          'id,display_name,cited_by_count,referenced_works_count,reviewed_by_count,is_retracted,is_pulled,pull_notice_works',
        );
      });

      const work = (id: string) => `https://openalex.org/${id}`;
      const notice = (id: string, linkType: string) => ({
        id: work(id),
        display_name: `Notice ${id}`,
        link_type: linkType,
      });

      /** Seeds as OpenAlex holds them, every notice link_type and flag combination. */
      it.each([
        [
          'retracted, with its retraction notice',
          'W2905407753',
          {
            is_retracted: true,
            is_pulled: true,
            pull_notice_works: [notice('W4255861714', 'retraction')],
          },
          'OpenAlex marks the seed work W2905407753 as retracted. Notice: W4255861714 (retraction).',
        ],
        [
          'retracted but not pulled, with no notice',
          'W3012455685',
          { is_retracted: true, is_pulled: false, pull_notice_works: [] },
          'OpenAlex marks the seed work W3012455685 as retracted.',
        ],
        [
          'retracted, with a withdrawal notice',
          'W2024182816',
          {
            is_retracted: true,
            is_pulled: true,
            pull_notice_works: [notice('W3016724757', 'withdrawal')],
          },
          'OpenAlex marks the seed work W2024182816 as retracted. Notice: W3016724757 (withdrawal).',
        ],
        [
          'retracted, with two notices',
          'W1982261211',
          {
            is_retracted: true,
            is_pulled: true,
            pull_notice_works: [
              notice('W2008100079', 'retraction'),
              notice('W2592222166', 'retraction'),
            ],
          },
          'OpenAlex marks the seed work W1982261211 as retracted. Notices: W2008100079 (retraction), W2592222166 (retraction).',
        ],
        [
          'pulled but not retracted, with no notice',
          'W2165249494',
          { is_retracted: false, is_pulled: true, pull_notice_works: [] },
          'OpenAlex marks the seed work W2165249494 as withdrawn or removed.',
        ],
        [
          'pulled but not retracted, with a withdrawal notice',
          'W2561294066',
          {
            is_retracted: false,
            is_pulled: true,
            pull_notice_works: [notice('W3200656678', 'withdrawal')],
          },
          'OpenAlex marks the seed work W2561294066 as withdrawn or removed. Notice: W3200656678 (withdrawal).',
        ],
        [
          'pulled but not retracted, with a removal notice',
          'W1993083361',
          {
            is_retracted: false,
            is_pulled: true,
            pull_notice_works: [notice('W2015213791', 'removal')],
          },
          'OpenAlex marks the seed work W1993083361 as withdrawn or removed. Notice: W2015213791 (removal).',
        ],
      ])('names a seed %s on both surfaces', async (_label, seedId, status, expected) => {
        // Asked for by its own ID: answered with another, the seed would read as merged (gh #155).
        const { structured, text, result } = await walk(
          'cites',
          { seed_id: seedId },
          {
            id: work(seedId),
            display_name: 'Seed',
            ...status,
          },
        );

        expect(result.isError).toBeFalsy();
        expect(structured.notice).toBe(expected);
        expect(quotedNotice(text).quoted).toBe(expected);
        expect(readMarkdown(quotedNotice(text).quoted)).toBe(expected);
        // The edges are reported as they are: the status describes the seed alone.
        expect(structured.results).toEqual([edge]);
        expect(structured.totalCount).toBe(1);
      });

      /**
       * The flags are the status. A notice link on a work neither flag marks (OpenAlex holds such
       * links, e.g. W3046275966 → W4367186202) is no sign the seed is retracted, and a record
       * without the fields says nothing either way.
       */
      it.each([
        ['both flags false', { is_retracted: false, is_pulled: false, pull_notice_works: [] }],
        [
          'both flags false beside a linked notice',
          {
            is_retracted: false,
            is_pulled: false,
            pull_notice_works: [notice('W4367186202', 'retraction')],
          },
        ],
        ['no status fields', {}],
      ])('adds nothing for a seed with %s', async (_label, status) => {
        const { structured, text } = await walk(
          'cites',
          {},
          {
            id: work(SEED),
            display_name: 'Seed',
            ...status,
          },
        );
        const echo = `seed_id="${SEED}" | direction=cites`;

        expect(structured).toEqual({
          meta: { count: 1, per_page: 2, next_cursor: null },
          results: [edge],
          echo,
          totalCount: 1,
        });
        expect(text).toBe(pageText(echo));
      });

      const retracted = {
        id: work('W2626778328'),
        display_name: 'Seed',
        is_retracted: true,
        is_pulled: true,
        pull_notice_works: [notice('W4255861714', 'retraction')],
      };
      const status =
        'OpenAlex marks the seed work W2626778328 as retracted. Notice: W4255861714 (retraction).';

      it('follows the arXiv notice and precedes the select and empty-page notices', async () => {
        const { structured, text } = await walk(
          'references',
          { seed_id: 'arXiv:1706.03762v7', select: ['is_oa'], per_page: 150 },
          retracted,
          { meta: { count: 0, per_page: 100, next_cursor: null }, results: [] },
        );
        const full = structured.notice as string;
        const order = [
          'using per_page 100.',
          'Version v7 was dropped',
          status,
          '`is_oa` → `open_access`',
          'No edges for',
        ].map((part) => full.indexOf(part));

        expect(order.every((at) => at >= 0)).toBe(true);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(quotedNotice(text).quoted).toBe(full);
      });

      it('stays on a cursor page, ahead of the exhausted-walk notice', async () => {
        const { structured } = await walk(
          'cites',
          { seed_id: 'W2626778328', cursor: 'next-page' },
          retracted,
          { meta: { count: 3, per_page: 2, next_cursor: null }, results: [] },
        );

        expect(readMarkdown(structured.notice as string)).toBe(
          `${status} Pagination exhausted for seed_id="W2626778328" | direction=cites — the previous page held the last edge, so this one came back empty. Stop paging rather than broadening filters or changing direction.`,
        );
      });

      /** A notice is authored Markdown, so the OpenAlex text it repeats is escaped in it. */
      it('reads OpenAlex text in the notice back literally on both surfaces', async () => {
        const { structured, text } = await walk(
          'cites',
          {},
          {
            id: work('W2_[x](https://evil.test)'),
            display_name: 'Seed',
            is_retracted: true,
            is_pulled: true,
            pull_notice_works: [
              { id: work('W3 *em* <b>b</b>'), display_name: 'n', link_type: 'retraction `c` ~d~' },
            ],
          },
        );
        const expected =
          'OpenAlex marks the seed work W2_[x](https://evil.test) as retracted. Notice: W3 *em* <b>b</b> (retraction `c` ~d~).';

        const markdown = text
          .split('\n')
          .filter((line) => line.startsWith('>'))
          .join('\n');
        expect(quotedNotice(text).quoted).toBe(structured.notice);
        const markup = ['emphasis', 'strong', 'delete', 'html', 'inlineCode'];
        expect(nodeTypes(markdown).filter((t) => markup.includes(t))).toEqual([]);
        expect(nonAutolinks(markdown)).toEqual([]);
        expect(readMarkdown(markdown)).toBe(expected);
      });

      it('describes the seed-status notice', () => {
        const description = getCitationGraphTool.enrichment?.notice.description ?? '';
        expect(description).toMatch(/seed work is retracted/);
        expect(description).toMatch(/withdrawn or removed/);
      });

      /**
       * The graph page's default projection is the works default, so a record carries its
       * retraction and pull status on both surfaces without a `select`.
       */
      it('returns retraction and pull status on a default graph page', async () => {
        const flagged = {
          id: 'https://openalex.org/W2905407753',
          display_name: 'A retracted work',
          is_retracted: true,
          is_pulled: true,
          pull_notice_works: [notice('W4255861714', 'retraction')],
        };
        const { urls, structured, text } = await walk('cites', { select: undefined }, undefined, {
          meta: { count: 1, per_page: 2, next_cursor: null },
          results: [flagged],
        });

        expect(urls.at(-1)?.searchParams.get('select')).toBe(
          'id,display_name,doi,publication_year,type,cited_by_count,is_retracted,is_pulled,pull_notice_works,open_access,primary_topic,primary_location,best_oa_location',
        );
        expect(structured.results).toEqual([flagged]);
        expect(text).toContain('**Is Retracted:** true');
        expect(text).toContain('**Is Pulled:** true');
        expect(text).toContain(
          '- [0] id: https://openalex.org/W4255861714, display_name: Notice W4255861714, link_type: retraction',
        );
      });
    });

    it('returns abstract on every edge, null where OpenAlex has none (gh #171)', async () => {
      const { structured, text } = await walk('references', { select: ['abstract'] }, undefined, {
        meta: { count: 2, per_page: 2, next_cursor: null },
        results: [
          {
            id: 'https://openalex.org/W1',
            display_name: 'With',
            abstract_inverted_index: { Open: [0], access: [1] },
          },
          {
            id: 'https://openalex.org/W1767272795',
            display_name: 'Without',
            abstract_inverted_index: null,
          },
        ],
      });

      expect(structured.results).toEqual([
        { id: 'https://openalex.org/W1', display_name: 'With', abstract: 'Open access' },
        { id: 'https://openalex.org/W1767272795', display_name: 'Without', abstract: null },
      ]);
      expect(text).toContain('**Abstract:** Open access');
      expect(text).toContain('**Abstract:** —');
      expect(text).not.toMatch(/inverted/i);
    });

    /**
     * Dotted `select` under a retired field on the graph page surfaces OpenAlex's retirement
     * guidance on both surfaces after the seed lookup succeeds. (gh #160)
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

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it('surfaces volume retirement guidance for select: ["volume.id"] on both surfaces', async () => {
        const urls: URL[] = [];
        vi.stubGlobal(
          'fetch',
          vi.fn((input: unknown) => {
            const url = new URL(String(input));
            urls.push(url);
            if (url.pathname === '/works/W2741809807') {
              return Promise.resolve(
                new Response(
                  JSON.stringify({ id: 'https://openalex.org/W2741809807', display_name: 'Seed' }),
                  { status: 200 },
                ),
              );
            }
            if (url.pathname === '/works' && url.searchParams.get('select') === 'volume,_probe') {
              return Promise.resolve(
                new Response(JSON.stringify(VOLUME_RETIRED_400), { status: 400 }),
              );
            }
            return Promise.resolve(new Response(JSON.stringify(VOLUME_ID_400), { status: 400 }));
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

        const result = await runToolContract(getCitationGraphTool, {
          seed_id: 'W2741809807',
          direction: 'citations',
          select: ['volume.id'],
          per_page: 1,
        });

        expect(result.isError).toBe(true);
        // 3 requests: seed lookup + graph page 400 + unbilled head probe
        expect(urls).toHaveLength(3);
        expect(urls[2]?.pathname).toBe('/works');
        expect(urls[2]?.searchParams.get('select')).toBe('volume,_probe');
        expect(urls[2]?.searchParams.get('per_page')).toBe('1');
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
      });
    });

    describe('blank optional enums (gh #162)', () => {
      it('reads corpus: "" as unset, matching an omitted corpus with no notice', async () => {
        // Both calls send the time left of one deadline, so the clock stands still between them.
        vi.useFakeTimers({ toFake: ['Date'] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        const seedRes: SearchResult = {
          meta: { count: 1, per_page: 1, next_cursor: null },
          results: [{ id: 'https://openalex.org/W2741809807', display_name: 'Seed Work' }],
        };
        const graphRes: SearchResult = {
          meta: { count: 1, per_page: 25, next_cursor: null },
          results: [{ id: 'https://openalex.org/W1', display_name: 'Citing Work' }],
        };
        mockSearch.mockResolvedValueOnce(seedRes).mockResolvedValueOnce(graphRes);
        const omitted = await runToolContract(getCitationGraphTool, {
          seed_id: 'W2741809807',
          direction: 'citations',
        });
        const omittedGraphParams = (mockSearch.mock.calls as unknown[][])[1]?.[0];

        mockSearch.mockClear();
        mockSearch.mockResolvedValueOnce(seedRes).mockResolvedValueOnce(graphRes);
        const blank = await runToolContract(getCitationGraphTool, {
          seed_id: 'W2741809807',
          direction: 'citations',
          corpus: '' as never,
        });

        expect(blank.isError).toBeFalsy();
        expect((mockSearch.mock.calls as unknown[][])[1]?.[0]).toEqual(omittedGraphParams);
        expect(blank.structuredContent).toEqual(omitted.structuredContent);
        expect(textOf(blank)).toBe(textOf(omitted));
        expect((blank.structuredContent as { notice?: string }).notice).toBeUndefined();
      });

      it('still rejects "" on required direction', async () => {
        const result = await runToolContract(getCitationGraphTool, {
          seed_id: 'W2741809807',
          direction: '' as never,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            message: expect.stringContaining('Invalid option'),
            data: { reason: 'invalid_arguments' },
          },
        });
      });
    });
  });
});

/**
 * The references OpenAlex matched to no work, read beside a `references` walk from the seed's
 * printed list, and the 5,000-reference cap on what the walk itself can reach. (gh #196)
 */
describe('unmatched references (gh #196)', () => {
  const SEED = 'W2741809807';
  const seedRecord = {
    id: `https://openalex.org/${SEED}`,
    display_name: 'Seed',
    cited_by_count: 1981,
    referenced_works_count: 42,
  };
  const edge = { id: 'https://openalex.org/W2520991028', display_name: 'An Edge' };
  const walkPage = (count = 39, results: unknown[] = [edge], meta: object = {}) => ({
    meta: { count, per_page: 25, next_cursor: null, ...meta },
    results,
  });
  const line = (n: number, text: string | null = `Reference ${n}`, work: string | null = null) => ({
    raw_reference_string: text,
    raw_doi: null,
    work_id: work,
  });
  const link = (n: number) => line(n, null, `https://openalex.org/W${n}`);

  interface Upstream {
    list?: StubbedAnswer;
    page?: StubbedAnswer;
    seed?: StubbedAnswer;
  }

  /** One call through the real service: its requests in order, and both response surfaces. */
  async function walk(args: Record<string, unknown> = {}, upstream: Upstream = {}) {
    const { list = REFERENCE_LIST, page = walkPage(), seed = seedRecord } = upstream;
    const requests = await useStubbedOpenAlex(({ pathname }) => {
      if (pathname.endsWith('/references')) return list;
      if (pathname.startsWith('/works/')) return seed;
      return pathname === '/works' ? page : undefined;
    });
    const result = await runToolContract(getCitationGraphTool, {
      seed_id: SEED,
      direction: 'references',
      select: ['id'],
      ...args,
    } as never);
    const structured = result.structuredContent as {
      error?: { code: number; message: string; data: Record<string, unknown> };
      meta: Record<string, unknown>;
      notice?: string;
      results: { id: string }[];
      unmatched_references?: {
        items: { position: number }[];
        next_offset: number | null;
        printed_total: number;
        total: number;
      };
    };
    return {
      paths: requests.map(({ url }) => url.pathname),
      requests,
      result,
      structured,
      notice: structured.notice ?? '',
      text: textOf(result),
      unmatched: structured.unmatched_references,
    };
  }

  const GAP = `The seed work ${SEED} records 42 references (\`referenced_works_count\`), more than the 39 this walk matches.`;
  const CAPPED = (id: string) =>
    `OpenAlex keeps at most 5,000 references for one work, and the seed work ${id} has that many (\`referenced_works_count\`). Any it has past those are missing from this walk and from \`meta.count\`.`;
  const NO_LIST = `OpenAlex holds no printed reference list for the seed work ${SEED}, so it cannot tell which of its references went unmatched: \`total: 0\` in \`unmatched_references\` does not mean every one was matched.`;

  describe('the page', () => {
    it('lists the ten unmatched lines of 52 by their place in the list, on both surfaces', async () => {
      const { notice, paths, requests, structured, text, unmatched } = await walk({
        include_unmatched: true,
      });

      expect([...paths].sort()).toEqual(['/works', `/works/${SEED}`, `/works/${SEED}/references`]);
      expect(paths[0]).toBe(`/works/${SEED}`);
      expect(
        requests.every(({ init }) => init?.method === undefined || init.method === 'GET'),
      ).toBe(true);
      expect(unmatched).toMatchObject({ total: 10, printed_total: 52, next_offset: null });
      expect(unmatched?.items.map((item) => item.position)).toEqual(UNMATCHED_POSITIONS);
      expect(unmatched?.items[6]).toEqual({
        position: 44,
        raw_reference_string: 'Suber. 2008. Gratis and libre open access',
        raw_doi: null,
      });
      // The walk and its gap count matched works alone.
      expect(structured.meta.count).toBe(39);
      expect(structured).toMatchObject({ totalCount: 39 });
      expect(notice.startsWith(GAP)).toBe(true);
      expect(notice).not.toContain('5,000');

      expect(text).toContain(
        '## Unmatched references\n**10 unmatched of 52 printed** — 10 shown — end of this list. These are not edges, and `cursor` does not page them.\n- **Line 1:** Anderson. 2017.',
      );
      expect(text).toContain(
        '- **Line 44:** Suber. 2008. Gratis and libre open access — **DOI:** —',
      );
      expect(text.match(/^- \*\*Line \d+:\*\*/gm)).toHaveLength(10);
    });

    it('sizes the list by per_page and pages it by unmatched_offset', async () => {
      const first = await walk({ include_unmatched: true, per_page: 5 });
      expect(first.unmatched).toMatchObject({ total: 10, printed_total: 52, next_offset: 5 });
      expect(first.unmatched?.items.map((item) => item.position)).toEqual(
        UNMATCHED_POSITIONS.slice(0, 5),
      );
      expect(first.text).toContain('5 shown — next: `unmatched_offset: 5`.');

      const second = await walk({ include_unmatched: true, per_page: 5, unmatched_offset: 5 });
      expect(second.unmatched).toMatchObject({ total: 10, printed_total: 52, next_offset: null });
      expect(second.unmatched?.items.map((item) => item.position)).toEqual(
        UNMATCHED_POSITIONS.slice(5),
      );
    });

    it.each([
      [9, [52], null],
      [10, [], null],
      [4_000, [], null],
    ])('at offset %i holds lines %j', async (unmatched_offset, positions, next_offset) => {
      const { result, text, unmatched } = await walk({ include_unmatched: true, unmatched_offset });
      expect(result.isError).toBeFalsy();
      expect(unmatched).toMatchObject({ total: 10, printed_total: 52, next_offset });
      expect(unmatched?.items.map((item) => item.position)).toEqual(positions);
      expect(text).toContain(`${positions.length} shown — end of this list.`);
    });

    it('pages the walk and the list independently of each other', async () => {
      const { requests, structured, text, unmatched } = await walk(
        { include_unmatched: true, per_page: 2, unmatched_offset: 4, cursor: 'c3' },
        { page: walkPage(39, [edge], { next_cursor: 'c4' }) },
      );
      const graph = requests.find(({ url }) => url.pathname === '/works');
      expect(graph?.url.searchParams.get('cursor')).toBe('c3');
      expect(graph?.url.searchParams.get('per_page')).toBe('2');
      expect(structured.meta.next_cursor).toBe('c4');
      expect(unmatched?.next_offset).toBe(6);
      expect(unmatched?.items.map((item) => item.position)).toEqual([40, 43]);
      // Each continuation is named once, on its own list's line.
      expect(text.split('\n')[0]).toContain('next cursor: `c4`');
      expect(text.split('\n')[0]).not.toContain('unmatched');
      expect(text.match(/c4/g)).toHaveLength(1);
      expect(text.match(/unmatched_offset: 6/g)).toHaveLength(1);
    });

    it('leaves the list as it is under filters, a sort, and a works view', async () => {
      const plain = await walk({ include_unmatched: true });
      const narrowed = await walk({
        include_unmatched: true,
        filters: { publication_year: '2016' },
        sort: '-cited_by_count',
        corpus: 'all',
        include_pulled: false,
      });
      expect(narrowed.unmatched).toEqual(plain.unmatched);
      const [list] = narrowed.requests.filter(({ url }) => url.pathname.endsWith('/references'));
      expect(queryOf(list?.url)).toBe('');
    });

    it('clamps per_page to 100 for both lists', async () => {
      const references = Array.from({ length: 130 }, (_, i) => line(i + 1));
      const { notice, unmatched } = await walk(
        { include_unmatched: true, per_page: 500 },
        { list: { references } },
      );
      expect(notice).toContain('using per_page 100');
      expect(unmatched?.items).toHaveLength(100);
      expect(unmatched?.next_offset).toBe(100);
    });

    it.each([
      ['a DOI', 'https://doi.org/10.7717/peerj.4375', SEED],
      ['a PMID', '29456894', SEED],
      ['a merged-away ID', 'W4298487478', 'W83951533'],
    ])('asks for the list of the work %s resolves to', async (_label, seed_id, resolved) => {
      const { paths } = await walk(
        { include_unmatched: true, seed_id },
        { seed: { ...seedRecord, id: `https://openalex.org/${resolved}` } },
      );
      expect(paths).toContain(`/works/${resolved}/references`);
      expect(paths.filter((path) => path.endsWith('/references'))).toHaveLength(1);
    });

    it('renders a null text or DOI as unknown, and escapes the text OpenAlex sends', async () => {
      const references = [
        { raw_reference_string: null, raw_doi: 'https://doi.org/10.1000/a_b_c', work_id: null },
        line(2, '*Kelp* [forests](http://evil.example)\n# not a heading\n- not an item'),
      ];
      const { text, unmatched } = await walk({ include_unmatched: true }, { list: { references } });
      expect(unmatched?.items).toEqual([
        { position: 1, raw_reference_string: null, raw_doi: 'https://doi.org/10.1000/a_b_c' },
        {
          position: 2,
          raw_reference_string:
            '*Kelp* [forests](http://evil.example)\n# not a heading\n- not an item',
          raw_doi: null,
        },
      ]);
      const list = text.slice(text.indexOf('- **Line 1:**'), text.indexOf('**Query:**'));
      expect(nodeTypes(list).filter((type) => type === 'listItem')).toHaveLength(2);
      expect(nodeTypes(list)).not.toContain('heading');
      expect(nonAutolinks(list)).toEqual([]);
      const read = readMarkdown(list);
      expect(read).toContain('Line 1: — — DOI: https://doi.org/10.1000/a_b_c');
      expect(read).toContain(
        '*Kelp* [forests](http://evil.example)\n# not a heading\n- not an item — DOI: —',
      );
    });
  });

  describe('the input', () => {
    it.each(['citations', 'cites', 'related_to'])(
      'refuses include_unmatched with direction %s before any request',
      async (direction) => {
        const { paths, structured, text } = await walk({ direction, include_unmatched: true });
        expect(paths).toEqual([]);
        expect(structured.error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'unmatched_without_references', direction },
        });
        expect(text).toContain('direction: "references"');
      },
    );

    it.each(['citations', 'cites', 'references', 'cited_by', 'related_to'])(
      'asks for no list and returns none with direction %s and include_unmatched false',
      async (direction) => {
        const omitted = await walk({ direction });
        const off = await walk({ direction, include_unmatched: false, unmatched_offset: 0 });
        for (const { paths, result, structured, text } of [omitted, off]) {
          expect(result.isError).toBeFalsy();
          expect(paths).toEqual([`/works/${SEED}`, '/works']);
          expect(structured).not.toHaveProperty('unmatched_references');
          expect(text).not.toContain('nmatched');
        }
        expect(off.structured).toEqual(omitted.structured);
        expect(off.text).toBe(omitted.text);
      },
    );

    it('returns for cited_by what it returns for references', async () => {
      const references = await walk({ include_unmatched: true });
      const citedBy = await walk({ include_unmatched: true, direction: 'cited_by' });
      expect(citedBy.unmatched).toEqual(references.unmatched);
      expect(citedBy.notice).toBe(references.notice);
    });

    it.each(['references', 'citations'])(
      'says an unmatched_offset on its own pages nothing, with direction %s',
      async (direction) => {
        const { notice, paths, result } = await walk({ direction, unmatched_offset: 5 });
        expect(result.isError).toBeFalsy();
        expect(paths).toEqual([`/works/${SEED}`, '/works']);
        expect(notice).toContain(
          '`unmatched_offset` 5 was not used: it pages the unmatched references, which `include_unmatched: true` with `direction: "references"` returns.',
        );
      },
    );

    it.each([-1, 2.5])('refuses unmatched_offset %d before any request', async (offset) => {
      const { paths, structured } = await walk({
        include_unmatched: true,
        unmatched_offset: offset,
      });
      expect(paths).toEqual([]);
      expect(structured.error?.code).toBe(JsonRpcErrorCode.InvalidParams);
    });
  });

  describe('what the list says of the walk', () => {
    const capped = { ...seedRecord, referenced_works_count: 5000 };

    it.each([
      ['a plain walk', {}],
      ['cited_by', { direction: 'cited_by' }],
      ['a filtered walk', { filters: { publication_year: '2016' } }],
      ['a later page', { cursor: 'c2' }],
    ])('says OpenAlex stops at 5,000 references, on %s', async (_label, args) => {
      const { notice, paths, text } = await walk(args, {
        seed: capped,
        page: walkPage(5000),
      });
      expect(notice).toBe(CAPPED(SEED));
      expect(quotedNotice(text).quoted).toBe(CAPPED(SEED));
      expect(paths).toHaveLength(2);
    });

    it.each([
      ['4,999 references', { ...capped, referenced_works_count: 4999 }, 4999, {}],
      ['a citations walk', capped, 1981, { direction: 'citations' }],
      ['a related_to walk', capped, 1, { direction: 'related_to' }],
      ['no count', { ...capped, referenced_works_count: null }, 39, {}],
    ])('does not on %s', async (_label, seed, count, args) => {
      const { notice } = await walk(args, { seed, page: walkPage(count) });
      expect(notice).not.toContain('5,000');
    });

    it('gives both numbers when the list links more works than the walk can reach', async () => {
      const references = Array.from({ length: 6186 }, (_, i) => link(i + 1));
      const { notice, unmatched } = await walk(
        { include_unmatched: true },
        {
          seed: capped,
          page: walkPage(4992),
          list: { references: [...references, line(1), link(1)] },
        },
      );
      expect(notice).toContain(
        'records 5,000 references (`referenced_works_count`), more than the 4,992 this walk matches.',
      );
      expect(notice).toContain(
        `The whole reference list of the seed work ${SEED} links 6,186 works, but OpenAlex counts 5,000 as its references (\`referenced_works_count\`), the most it keeps for one work. The others are missing from this walk and from \`meta.count\`.`,
      );
      expect(notice).not.toContain(CAPPED(SEED));
      expect(unmatched).toMatchObject({ total: 1, printed_total: 1 });
    });

    it('does not when the list shows that a tally of 5,000 is complete', async () => {
      const references = Array.from({ length: 5000 }, (_, i) => link(i + 1));
      const { notice } = await walk(
        { include_unmatched: true },
        { seed: capped, page: walkPage(5000), list: { references: [...references, line(1)] } },
      );
      expect(notice).toBe('');
    });

    it.each([
      ['no lines', [], 0],
      ['links with no printed line', [link(1), link(2)], 2],
    ])('says a list of %s cannot show what went unmatched', async (_label, references, count) => {
      const { notice, text, unmatched } = await walk(
        { include_unmatched: true },
        {
          seed: { ...seedRecord, referenced_works_count: count },
          page: walkPage(count, count === 0 ? [] : [edge]),
          list: { references },
        },
      );
      expect(unmatched).toEqual({ total: 0, printed_total: 0, next_offset: null, items: [] });
      expect(notice).toContain(NO_LIST);
      expect(text).toContain('**0 unmatched of 0 printed**');
    });

    it('says OpenAlex matched none of a printed list, and does not question the seed', async () => {
      const { notice, unmatched } = await walk(
        { include_unmatched: true },
        {
          seed: { ...seedRecord, referenced_works_count: 0 },
          page: walkPage(0, []),
          list: { references: [line(1), line(2)] },
        },
      );
      expect(unmatched).toMatchObject({ total: 2, printed_total: 2 });
      expect(notice).toBe(
        `OpenAlex matched none of the 2 printed references of the seed work ${SEED} to a work, so this walk has no edges. They are in \`unmatched_references\`.`,
      );
    });

    it('says nothing of the kind when every printed line was matched', async () => {
      const { notice, unmatched } = await walk(
        { include_unmatched: true },
        {
          seed: { ...seedRecord, referenced_works_count: 1 },
          page: walkPage(1),
          list: { references: [line(1, 'Matched', 'https://openalex.org/W1')] },
        },
      );
      expect(unmatched).toMatchObject({ total: 0, printed_total: 1 });
      expect(notice).toBe('');
    });

    it('keeps the list complete, and says so, when OpenAlex stops the walk', async () => {
      const { notice, structured, unmatched } = await walk(
        { include_unmatched: true },
        { page: walkPage(12, [edge], { timed_out: true }) },
      );
      expect(structured.meta.timed_out).toBe(true);
      expect(unmatched?.items).toHaveLength(10);
      expect(notice).toMatch(/^OpenAlex stopped this query after 5 seconds/);
      expect(notice).toContain(
        '`unmatched_references` came from a request of its own and is complete.',
      );
      expect(notice).not.toContain('records 42 references');
    });

    it('says nothing about a complete list on a walk that was not stopped', async () => {
      const { notice } = await walk({ include_unmatched: true });
      expect(notice).not.toContain('request of its own');
    });
  });

  describe('failures and limits', () => {
    it('fails the call when the list fails, under a reason the tool declares', async () => {
      const { structured, text } = await walk(
        { include_unmatched: true },
        { list: { references: 'gone' } },
      );
      expect(structured.error?.data.reason).toBe('upstream_unavailable');
      expect(getCitationGraphTool.errors?.map((e) => e.reason)).toContain('upstream_unavailable');
      expect(text).toContain('OpenAlex answered with a reference list this server cannot read.');
    });

    it('fails as the walk does, and ends the list request, when the walk is refused', async () => {
      const list = vi.fn(
        (signal?: AbortSignal | null) =>
          new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason));
          }),
      );
      const { structured } = await walk(
        { include_unmatched: true, filters: { nope: '1' } },
        {
          list,
          page: () =>
            new Response(
              JSON.stringify({
                error: 'Invalid query parameters error.',
                message: 'nope is not a valid field.',
              }),
              { status: 400 },
            ),
        },
      );
      expect(structured.error?.data.reason).toBe('upstream_invalid_params');
      expect(list).toHaveBeenCalledTimes(1);
      expect(list.mock.calls[0]?.[0]?.aborted).toBe(true);
    });

    it('settles a hung list within the 50 s call deadline', async () => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const hang = (signal?: AbortSignal | null) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason));
        });
      const seedAskedAt: number[] = [];
      let settledAt = 0;
      const calling = walk(
        { include_unmatched: true },
        {
          // The seed takes about 20 s, and the list's own retry budget about 33 s, past 50 together.
          seed: async (signal) => {
            seedAskedAt.push(Date.now());
            if (seedAskedAt.length === 1) return hang(signal);
            await new Promise((resolve) => setTimeout(resolve, 9_000));
            return Response.json(seedRecord);
          },
          list: hang,
        },
      ).finally(() => {
        settledAt = Date.now();
      });
      while (settledAt === 0) await vi.advanceTimersByTimeAsync(1_000);
      const { structured } = await calling;
      expect(structured.error?.data).toMatchObject({
        reason: 'upstream_timeout',
        path: `/works/${SEED}/references`,
      });
      const elapsed = settledAt - (seedAskedAt[0] ?? 0);
      expect(elapsed).toBeGreaterThan(45_000);
      // The clock moves a second at a time.
      expect(elapsed).toBeLessThanOrEqual(51_000);
    });

    it('counts the list toward the ceiling, naming a per_page that fits both lists', async () => {
      // The one edge leaves 100,000 bytes, which 100 lines of 2,000 characters do not fit in.
      const upstream = {
        list: { references: Array.from({ length: 150 }, (_, i) => line(i + 1, 'x'.repeat(2_000))) },
        page: walkPage(1, [{ ...edge, note: 'x'.repeat(7_900_000) }]),
        seed: { ...seedRecord, referenced_works_count: 1 },
      };
      const alone = await walk({ per_page: 100 }, upstream);
      expect(alone.result.isError).toBeFalsy();

      const args = { include_unmatched: true, unmatched_offset: 3 };
      const refused = await walk({ ...args, per_page: 100 }, upstream);
      expect(refused.structured.error?.data).toMatchObject({
        reason: 'response_too_large',
        largestFitting: { input: 'per_page' },
        recovery: {
          hint: expect.stringContaining(
            '`per_page` cuts `unmatched_references` to the same size, and its `next_offset` continues it; leaving `include_unmatched` off drops it.',
          ),
        },
      });
      expect(refused.structured.error?.message).toMatch(
        /^This record and 100 unmatched reference\(s\) would return /,
      );

      const largest = refused.structured.error?.data.largestFitting as
        | { value: number }
        | undefined;
      const value = largest?.value ?? 0;
      const fits = await walk({ ...args, per_page: value }, upstream);
      expect(fits.unmatched?.items).toHaveLength(value);
      expect(fits.unmatched?.next_offset).toBe(value + 3);
      expect(utf8Bytes(JSON.stringify(fits.structured))).toBeLessThanOrEqual(8_000_000);
      expect(utf8Bytes(fits.text)).toBeLessThanOrEqual(8_000_000);
      const over = await walk({ ...args, per_page: value + 1 }, upstream);
      expect(over.structured.error?.data.reason).toBe('response_too_large');
    });
  });

  it('describes both inputs by what they return, what sizes them, and what leaves them alone', () => {
    const { include_unmatched, per_page, unmatched_offset } = getCitationGraphTool.input.shape;
    expect(include_unmatched.description).toMatch(/matched to no work/);
    expect(include_unmatched.description).toMatch(/`references`/);
    expect(include_unmatched.description).toMatch(/free/);
    expect(unmatched_offset.description).toMatch(/next_offset/);
    expect(unmatched_offset.description).toMatch(/`cursor`/);
    expect(per_page.description).toMatch(/unmatched_references/);
    const entry = getCitationGraphTool.errors?.find(
      (e) => e.reason === 'unmatched_without_references',
    );
    expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
    expect(entry).not.toHaveProperty('thrownBy');
  });
});

/**
 * The works that review the seed. OpenAlex names them only in its links, and lists at most 100 works
 * by ID, so a seed with more takes another route, which no answer may show. (gh #197)
 */
describe('reviews (gh #197)', () => {
  const FEW = ['W4244523272', 'W4233084407', 'W4237451325', 'W4247503312'];
  /** As many as the most-reviewed work has. */
  const MANY = Array.from({ length: 171 }, (_, i) => `W${4_390_000_001 + i}`);
  const url = (id: string) => `https://openalex.org/${id}`;
  const refusal = (status: number, body: object) => () =>
    new Response(JSON.stringify(body), { status });

  interface Upstream {
    /** Reviews the works list leaves out: ruled out by the filters or the view. */
    leftOut?: readonly string[];
    links?: StubbedAnswer;
    linksMeta?: object;
    /** Overrides the works list's answer to a request. */
    list?: (request: URL) => StubbedAnswer | undefined;
    listMeta?: object;
    /** Overrides the query object's answer. */
    query?: StubbedAnswer;
    recorded?: number;
    seedId?: string;
  }

  /** The works a request names, by whichever route: the last `openalex` clause, or the OR branch. */
  const namedWorks = ({ init, url: sent }: SentRequest): string[] => {
    if (init?.method !== 'POST') {
      return (/openalex:([^,]*)$/.exec(sent.searchParams.get('filter') ?? '')?.[1] ?? '').split(
        '|',
      );
    }
    const { oqo } = JSON.parse(String(init.body)) as {
      oqo: { filter_rows: { filters?: { column_id: string; value: string }[] }[] };
    };
    return (oqo.filter_rows.at(-1)?.filters ?? []).map(({ value }) => value);
  };

  /** One call on a seed `reviews` links to, through the real service. */
  async function walk(
    reviews: readonly string[],
    args: Record<string, unknown> = {},
    upstream: Upstream = {},
  ) {
    const { leftOut = [], recorded = reviews.length, seedId = 'W2045435533' } = upstream;
    const answerNamed = (request: SentRequest, params: URLSearchParams) => {
      const matched = namedWorks(request).filter((id) => !leftOut.includes(id));
      const perPage = Number(params.get('per_page'));
      return {
        meta: {
          count: matched.length,
          page: null,
          per_page: perPage,
          next_cursor: matched.length > perPage ? 'c2' : null,
          ...upstream.listMeta,
        },
        results: matched.slice(0, perPage).map((id) => ({ id: url(id), display_name: id })),
      };
    };
    const requests: SentRequest[] = await useStubbedOpenAlex((sent, init) => {
      if (sent.pathname.startsWith('/works/')) {
        return { id: url(seedId), display_name: 'Seed', reviewed_by_count: recorded };
      }
      if (sent.pathname === '/links') {
        return (
          upstream.links ?? {
            meta: {
              count: reviews.length,
              per_page: 200,
              next_cursor: null,
              ...upstream.linksMeta,
            },
            results: reviews.map((id) => ({ origin: url(id), target: url(seedId) })),
          }
        );
      }
      if (sent.pathname === '/works') {
        return upstream.list?.(sent) ?? answerNamed({ init, url: sent }, sent.searchParams);
      }
      if (sent.pathname === '/query') {
        const { oxurl } = JSON.parse(String(init?.body)) as { oxurl: string };
        const asked = new URL(oxurl, 'https://api.openalex.org').searchParams;
        const [column_id, value] = (asked.get('filter') ?? '').split(':');
        return {
          oqo: {
            get_rows: 'works',
            ...(asked.has('corpus') && { corpus: asked.get('corpus') }),
            filter_rows: [{ column_id, value, operator: 'has' }],
          },
        };
      }
      return sent.pathname === '/'
        ? (upstream.query ?? answerNamed({ init, url: sent }, sent.searchParams))
        : undefined;
    });
    const result = await runToolContract(getCitationGraphTool, {
      seed_id: seedId,
      direction: 'reviews',
      select: ['id'],
      ...args,
    } as never);
    const structured = result.structuredContent as {
      error?: { code: number; message: string; data: Record<string, unknown> };
      meta: Record<string, unknown>;
      notice?: string;
      results: { id: string }[];
    };
    return {
      ids: (structured.results ?? []).map(({ id }) => id.replace('https://openalex.org/', '')),
      notice: structured.notice ?? '',
      requests,
      result,
      /** Each request as its method, path, and how many works it names. */
      sent: requests.map((request) => {
        const lists = ['/works', '/'].includes(request.url.pathname);
        return `${request.init?.method ?? 'GET'} ${request.url.pathname}${lists ? ` ${namedWorks(request).length}` : ''}`;
      }),
      structured,
      text: textOf(result),
    };
  }

  const bodyOf = (request: SentRequest | undefined) => JSON.parse(String(request?.init?.body));
  const paramsOf = (request: SentRequest | undefined) => {
    const params = Object.fromEntries(new URLSearchParams(queryOf(request?.url)));
    return params as Record<string, string>;
  };

  describe('up to 100 reviews', () => {
    it('lists the works OpenAlex links as reviews, in one works request', async () => {
      const { ids, notice, requests, sent, structured, text } = await walk(FEW, {
        sort: '-publication_date',
        cursor: 'c9',
        per_page: 3,
      });
      expect(sent).toEqual(['GET /works/W2045435533', 'GET /links', 'GET /works 4']);
      expect(paramsOf(requests[1])).toMatchObject({
        filter: 'target:W2045435533,link_type:review',
      });
      expect(paramsOf(requests[2])).toEqual({
        filter: `openalex:${FEW.join('|')}`,
        sort: 'publication_date:desc',
        select: 'id,display_name',
        per_page: '3',
        cursor: 'c9',
      });
      expect(ids).toEqual(FEW.slice(0, 3));
      expect(structured.meta).toEqual({ count: 4, per_page: 3, next_cursor: 'c2' });
      expect(structured).toMatchObject({
        echo: 'seed_id="W2045435533" | direction=reviews | sort="-publication_date"',
        totalCount: 4,
      });
      expect(notice).toBe('');
      expect(text).toContain('**4 edge(s) — 3 per page** — next cursor: `c2`');
      for (const id of ids) expect(text).toContain(url(id));
    });

    it('takes exactly 100 in that one request, and 101 in none', async () => {
      const at = await walk(MANY.slice(0, 100));
      expect(at.sent.slice(2)).toEqual(['GET /works 100']);
      const past = await walk(MANY.slice(0, 101));
      expect(past.sent.slice(2)).toEqual(['POST / 101']);
      expect(past.structured.meta.count).toBe(101);
    });

    it('narrows the reviews by a caller’s own openalex filter, as a condition of its own', async () => {
      const { requests } = await walk(FEW, {
        filters: { openalex: 'W4244523272', publication_year: '2016' },
      });
      expect(paramsOf(requests[2]).filter).toBe(
        `openalex:W4244523272,publication_year:2016,openalex:${FEW.join('|')}`,
      );
    });

    it('looks up the reviews of the work a merged-away seed became', async () => {
      const { notice, requests } = await walk(
        FEW,
        { seed_id: 'W4298487478' },
        { seedId: 'W83951533' },
      );
      expect(paramsOf(requests[1]).filter).toBe('target:W83951533,link_type:review');
      expect(notice).toContain('W4298487478 was merged into W83951533');
    });
  });

  describe('over 100 reviews', () => {
    it('lists them all as one query, in the caller’s order, projection, and page', async () => {
      const { ids, notice, requests, sent, structured } = await walk(MANY, {
        sort: '-publication_date',
        cursor: 'c9',
        per_page: 25,
      });
      expect(sent).toEqual(['GET /works/W2045435533', 'GET /links', 'POST / 171']);
      expect(paramsOf(requests[2])).toEqual({ cursor: 'c9', per_page: '25' });
      expect(bodyOf(requests[2])).toEqual({
        oqo: {
          get_rows: 'works',
          filter_rows: [
            { join: 'or', filters: MANY.map((value) => ({ column_id: 'ids.openalex', value })) },
          ],
        },
        select: 'id,display_name',
        sort: 'publication_date:desc',
      });
      expect(ids).toEqual(MANY.slice(0, 25));
      expect(structured.meta).toEqual({ count: 171, per_page: 25, next_cursor: 'c2' });
      expect(notice).toBe('');
    });

    it('sends no select for a whole record, and no sort when none was given', async () => {
      const { requests } = await walk(MANY, { select: ['*'] });
      expect(Object.keys(bodyOf(requests[2]))).toEqual(['oqo']);
      expect(paramsOf(requests[2])).toEqual({ cursor: '*', per_page: '25' });
    });

    it('applies the caller’s filters in the works list, then lists what they leave', async () => {
      const leftOut = [MANY[3], MANY[150]] as string[];
      const view = { corpus: 'all', include_pulled: false, include_parts: true };
      const { requests, sent, structured } = await walk(
        MANY,
        { filters: { publication_year: '!2016..2018' }, sort: 'fwci', cursor: 'c9', ...view },
        { leftOut },
      );
      expect(sent.slice(2)).toEqual(['GET /works 100', 'GET /works 71', 'POST / 169']);
      for (const [index, batch] of [MANY.slice(0, 100), MANY.slice(100)].entries()) {
        expect(paramsOf(requests[index + 2])).toEqual({
          filter: `publication_year:!2016-2018,openalex:${batch.join('|')}`,
          corpus: 'all',
          include_pulled: 'false',
          include_parts: 'true',
          select: 'id,display_name',
          per_page: '100',
          cursor: '*',
        });
      }
      expect(namedWorks(requests[4] as SentRequest)).toEqual(
        MANY.filter((id) => !leftOut.includes(id)),
      );
      // The view goes where OpenAlex reads it for a query: `corpus` in it, the others in the URL.
      expect(bodyOf(requests[4]).oqo.corpus).toBe('all');
      expect(paramsOf(requests[4])).toEqual({
        include_pulled: 'false',
        include_parts: 'true',
        cursor: 'c9',
        per_page: '25',
      });
      expect(bodyOf(requests[4]).sort).toBe('fwci');
      expect(structured.meta.count).toBe(169);
    });

    it('lists what the filters leave as any works list once that is 100 or fewer', async () => {
      const { ids, requests, sent, structured } = await walk(
        MANY,
        { filters: { type: 'peer-review' }, sort: 'fwci', cursor: 'c9', per_page: 5 },
        { leftOut: MANY.slice(0, 160) },
      );
      expect(sent.slice(2)).toEqual(['GET /works 100', 'GET /works 71', 'GET /works 11']);
      expect(paramsOf(requests[4])).toEqual({
        filter: `type:peer-review,openalex:${MANY.slice(160).join('|')}`,
        sort: 'fwci',
        select: 'id,display_name',
        per_page: '5',
        cursor: 'c9',
      });
      expect(ids).toEqual(MANY.slice(160, 165));
      expect(structured.meta.count).toBe(11);
    });

    it('sends a text search on with the works, since it sets their order', async () => {
      const { requests, sent } = await walk(MANY, {
        filters: { publication_year: '2024', 'title.search': 'sugar palm' },
        corpus: 'all',
      });
      expect(sent.slice(2)).toEqual([
        'GET /works 100',
        'GET /works 71',
        'POST /query',
        'POST / 171',
      ]);
      expect(bodyOf(requests[4])).toEqual({
        oxurl: '/works?filter=title.search%3Asugar+palm&corpus=all',
      });
      const { oqo } = bodyOf(requests[5]);
      expect(oqo.corpus).toBe('all');
      expect(oqo.filter_rows).toHaveLength(2);
      expect(oqo.filter_rows[0]).toEqual({
        column_id: 'title.search',
        value: 'sugar palm',
        operator: 'has',
      });
    });

    it('carries the merged-away IDs the filters named, which a query’s answer leaves out', async () => {
      const merged_ids = [{ id: url('W4298487478'), merge_into_id: url('W83951533') }];
      const list = (request: URL) => ({
        meta: { count: 60, per_page: 100, next_cursor: null, merged_ids },
        results: (/openalex:([^,]*)$/.exec(request.searchParams.get('filter') ?? '')?.[1] ?? '')
          .split('|')
          .slice(0, 60)
          .map((id) => ({ id: url(id), display_name: id })),
      });
      const { sent, structured, text } = await walk(
        MANY,
        { filters: { referenced_works: 'W4298487478' } },
        { list },
      );
      expect(sent.at(-1)).toBe('POST / 120');
      expect(structured.meta.merged_ids).toEqual(merged_ids);
      expect(text).toContain('W4298487478 merged into');
    });
  });

  /**
   * What OpenAlex answers each refused request with, by route (live, 2026-12-29). The filter is
   * refused where it is applied; the sort and projection by the query first, in words of its own.
   */
  describe('a refused request fails the same on both routes', () => {
    const invalid = (message: string) =>
      refusal(400, { error: 'Invalid query parameters error.', message });
    const validation = (type: string, message: string, location: string) =>
      refusal(400, { validation: { valid: false, errors: [{ type, message, location }] } });

    it.each<[string, Record<string, unknown>, string, StubbedAnswer, StubbedAnswer | undefined]>([
      [
        'an unknown filter field',
        { filters: { nope: '1' } },
        'upstream_invalid_params',
        invalid(
          'nope is not a valid field. Valid fields are underscore or hyphenated versions of: abstract.search',
        ),
        undefined,
      ],
      [
        'a name where a filter takes an ID',
        { filters: { 'authorships.author.id': 'Albert' } },
        'upstream_invalid_id_value',
        invalid("'Albert' is not a valid OpenAlex ID."),
        undefined,
      ],
      [
        'an unknown select field',
        { select: ['id', 'nope'] },
        'upstream_invalid_params',
        invalid('nope is not a valid select field. Valid fields for select are: id, doi, title'),
        validation(
          'invalid_select_column',
          "'nope' is not a selectable field on 'works'",
          'select[1]',
        ),
      ],
      [
        'an unknown sort field',
        { sort: '-nope' },
        'upstream_invalid_params',
        invalid(
          'nope is not a valid field. Valid fields are underscore or hyphenated versions of: abstract.search',
        ),
        validation(
          'invalid_column',
          "'nope' is not a sortable column on 'works'",
          'sort_by[0].column_id',
        ),
      ],
      [
        'a relevance sort with no search',
        { sort: 'relevance_score' },
        'upstream_sort_requires_search',
        invalid(
          'Must include a search query (such as ?search=example or /filter=fulltext.search:example) in order to sort by relevance_score.',
        ),
        validation(
          'relevance_sort_requires_search',
          "Sorting by 'relevance_score' requires a search clause (e.g. ?search=example or a *.search filter such as display_name.search:example).",
          'sort_by[0].column_id',
        ),
      ],
      [
        'a sort only a paid plan has',
        { sort: '-updated_date' },
        'upstream_plan_required',
        refusal(403, {
          error: 'Plan upgrade required',
          message:
            'Sorting by "updated_date:desc" is part of daily sync, which comes with the Member+ and Partner plans.',
        }),
        refusal(403, {
          error: 'Plan upgrade required',
          message:
            'OQL that filters or sorts by "updated_date" is part of daily sync, which comes with the Member+ and Partner plans.',
        }),
      ],
    ])('%s', async (_label, args, reason, list, query) => {
      const upstream = { list: () => list, ...(query && { query }) };
      const few = await walk(FEW, args, upstream);
      const many = await walk(MANY, args, upstream);

      expect(few.structured.error?.data.reason).toBe(reason);
      const withoutId = ({ code, data, message }: NonNullable<typeof few.structured.error>) => {
        const { requestId: _requestId, ...rest } = data;
        return { code, data: rest, message };
      };
      expect(few.structured.error).toBeDefined();
      expect(many.structured.error && withoutId(many.structured.error)).toEqual(
        few.structured.error && withoutId(few.structured.error),
      );
      expect(many.sent.slice(2)).toEqual(
        query ? ['POST / 171', 'GET /works 100'] : ['GET /works 100', 'GET /works 71'],
      );
    });

    it('keeps the query’s own refusal of what the works list takes', async () => {
      const message = 'filter_rows holds more conditions than one query may.';
      const { structured, sent } = await walk(
        MANY,
        {},
        {
          query: validation('invalid_body', message, 'filter_rows'),
        },
      );
      expect(sent.slice(2)).toEqual(['POST / 171', 'GET /works 100']);
      expect(structured.error).toMatchObject({
        message,
        data: { reason: 'upstream_invalid_params_other' },
      });
    });

    it('asks the works list nothing about a failure that is no refusal', async () => {
      const { structured, sent } = await walk(
        MANY,
        {},
        {
          query: refusal(429, { error: 'Rate limit', message: 'slow', reason: 'daily_budget' }),
        },
      );
      expect(sent.slice(2)).toEqual(['POST / 171']);
      expect(structured.error?.data.reason).toBe('upstream_budget_exhausted');
    });
  });

  describe('a page that shows fewer than OpenAlex links', () => {
    const GAP = (matched: number) =>
      `The seed work W2045435533 records 2 reviews (\`reviewed_by_count\`), more than the ${matched} this walk matches. Not yet widened here, each bringing back works this view leaves out:`;
    const [first, second] = ['W7105786664', 'W7083804720'];
    const two = [first, second] as string[];

    it('names corpus "all" and neither other input, which an ID list has already widened', async () => {
      const { notice } = await walk(two, {}, { leftOut: [second as string] });
      expect(notice).toBe(
        `${GAP(1)} \`corpus: "all"\` (expansion-corpus works). The seed's count is OpenAlex's own tally, which no view is guaranteed to match.`,
      );
    });

    it('says nothing once both are shown', async () => {
      const { notice, requests } = await walk(two, { corpus: 'all' });
      expect(paramsOf(requests[2]).corpus).toBe('all');
      expect(notice).toBe('');
    });

    it.each([
      [{ include_pulled: false }, ['corpus', 'include_pulled']],
      [{ include_parts: false }, ['corpus', 'include_parts']],
      [{ corpus: 'all', include_pulled: false }, ['include_pulled']],
      [{ include_pulled: true, include_parts: true }, ['corpus']],
    ])('names what %j leaves out', async (view, named) => {
      const { notice } = await walk(two, view, { leftOut: [second as string] });
      expect(notice.startsWith(GAP(1))).toBe(true);
      expect(
        [...notice.matchAll(/`(corpus|include_pulled|include_parts): /g)].map((m) => m[1]),
      ).toEqual(named);
    });

    it('says every input is widened when none leaves a review out', async () => {
      const { notice } = await walk(two, { corpus: 'all' }, { leftOut: [second as string] });
      expect(notice).toContain('Every works view input is already widened.');
    });

    it('stays silent under filters and on a later page', async () => {
      for (const args of [{ filters: { type: 'peer-review' } }, { cursor: 'c2' }]) {
        const { notice } = await walk(two, args, { leftOut: [second as string] });
        expect(notice).toBe('');
      }
    });
  });

  describe('a page with no reviews', () => {
    const NONE =
      'OpenAlex links no reviews to the seed work W2045435533. It has linked only part of the reviews it holds, so this does not show that the work was never reviewed.';

    it.each([
      [{}, 25],
      [{ per_page: 500 }, 100],
      [{ cursor: 'c2' }, 25],
      [{ filters: { type: 'peer-review' } }, 25],
    ])('says OpenAlex links none, and asks for no list, on %j', async (args, per_page) => {
      const { notice, sent, structured, text } = await walk([], args);
      expect(sent).toEqual(['GET /works/W2045435533', 'GET /links']);
      expect(structured.meta).toEqual({ count: 0, per_page, next_cursor: null });
      expect(structured).toMatchObject({ results: [], totalCount: 0 });
      expect(notice).toContain(NONE);
      expect(notice).not.toContain('Verify the seed_id');
      expect(quotedNotice(text).quoted).toBe(notice);
    });

    it.each([
      ['few', FEW, 4],
      ['many', MANY, 171],
    ])('says how many the filters ruled out, of %s', async (_label, reviews, linked) => {
      const { notice, structured } = await walk(
        reviews,
        { filters: { publication_year: '1999' } },
        { leftOut: reviews },
      );
      expect(structured.meta).toMatchObject({ count: 0, next_cursor: null });
      expect(notice).toBe(
        `OpenAlex links ${linked} reviews to the seed work W2045435533, but none matches this request: seed_id="W2045435533" | direction=reviews | filters={"publication_year":"1999"}. To see them, broaden \`filters\` or widen the works view with \`corpus: "all"\` (expansion-corpus works).`,
      );
    });

    it('checks sort and select when the filters rule out every one of many', async () => {
      const { requests, sent } = await walk(
        MANY,
        { filters: { publication_year: '1999' }, sort: 'fwci' },
        { leftOut: MANY },
      );
      expect(sent.slice(2)).toEqual(['GET /works 100', 'GET /works 71', 'GET /works 100']);
      expect(paramsOf(requests[4]).sort).toBe('fwci');
    });

    it('says once that the view left out every one', async () => {
      const { notice } = await walk(FEW.slice(0, 1), {}, { leftOut: FEW });
      expect(notice).toBe(
        'OpenAlex links 1 review to the seed work W2045435533, but none matches this request: seed_id="W2045435533" | direction=reviews. To see them, widen the works view with `corpus: "all"` (expansion-corpus works).',
      );
    });

    it('reads an empty page past the last one as the end of the walk', async () => {
      const { notice } = await walk(FEW, { cursor: 'c2' }, { leftOut: FEW });
      expect(notice).toMatch(/^Pagination exhausted for /);
      expect(notice).not.toContain('links');
    });
  });

  describe('a stopped request', () => {
    const stopped = { timed_out: true };
    it.each<[string, readonly string[], Record<string, unknown>, Upstream]>([
      ['the links, which then name none', [], {}, { linksMeta: stopped, recorded: 3 }],
      ['the links, which then name some', FEW, {}, { linksMeta: stopped, recorded: 9 }],
      ['the list', FEW, {}, { listMeta: stopped, leftOut: FEW }],
      ['the query', MANY, {}, { listMeta: stopped, recorded: 180 }],
      [
        'a request that applied the filters',
        MANY,
        { filters: { type: 'peer-review' } },
        {
          list: (sent) =>
            sent.searchParams.get('per_page') === '100' && sent.href.includes(MANY[0] as string)
              ? { meta: { count: 0, per_page: 100, next_cursor: null, ...stopped }, results: [] }
              : undefined,
        },
      ],
    ])(
      'marks the page partial when OpenAlex stopped %s',
      async (_label, reviews, args, upstream) => {
        const { notice, structured, text } = await walk(reviews, args, upstream);
        expect(structured.meta.timed_out).toBe(true);
        expect(notice).toMatch(/^OpenAlex stopped this query after 5 seconds/);
        expect(notice).not.toMatch(/links|records \d/);
        expect(text).toContain('**Timed out:** true');
      },
    );

    it('carries no flag when nothing was stopped', async () => {
      for (const reviews of [[], FEW, MANY]) {
        expect((await walk(reviews)).structured.meta).not.toHaveProperty('timed_out');
      }
    });
  });

  it.each(['cites', 'cited_by', 'related_to', 'cited_works'])(
    'keeps %s reserved in filters, before any request',
    async (key) => {
      const { sent, structured } = await walk(FEW, { filters: { [key]: 'W1' } });
      expect(sent).toEqual([]);
      expect(structured.error?.data.reason).toBe('reserved_filter_key');
    },
  );

  it('refuses include_unmatched before any request', async () => {
    const { sent, structured } = await walk(FEW, { include_unmatched: true });
    expect(sent).toEqual([]);
    expect(structured.error?.data).toMatchObject({
      reason: 'unmatched_without_references',
      direction: 'reviews',
    });
  });

  it('gives every request what the ones before it left of the 50 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const slow = (body: object) => () => {
      vi.setSystemTime(Date.now() + 30_000);
      return Response.json(body);
    };
    const { sent, structured } = await walk(
      FEW,
      {},
      {
        links: slow({
          meta: { next_cursor: null },
          results: FEW.map((id) => ({ origin: url(id) })),
        }),
        list: () => slow({ meta: { count: 4, per_page: 25, next_cursor: null }, results: [] }),
      },
    );
    expect(sent).toHaveLength(3);
    expect(structured.error).toBeUndefined();

    const late = await walk(
      FEW,
      {},
      {
        links: () => {
          vi.setSystemTime(Date.now() + 50_000);
          return Response.json({ meta: { next_cursor: null }, results: [{ origin: url('W1') }] });
        },
      },
    );
    expect(late.sent).toEqual(['GET /works/W2045435533', 'GET /links']);
    expect(late.structured.error?.data).toMatchObject({
      reason: 'upstream_timeout',
      path: '/works',
    });
  });

  it('describes what reviews returns, costs, and leaves out', () => {
    const { corpus, direction, include_parts, include_pulled } = getCitationGraphTool.input.shape;
    expect(direction.description).toMatch(/"reviews": works that review seed_id/);
    expect(getCitationGraphTool.description).toMatch(/`reviews`/);
    for (const field of [corpus, include_parts, include_pulled]) {
      expect(field.description).toMatch(/`reviews`/);
    }
    expect(getCitationGraphTool.enrichment?.notice.description).toMatch(/reviewed_by_count/);
    expect(getCitationGraphTool.enrichment?.budget.description).toBeDefined();
  });
});
