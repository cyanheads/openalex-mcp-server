/**
 * @fileoverview Tests for openalex_analyze_trends tool.
 * @module mcp-server/tools/definitions/analyze-trends.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { invalidParams, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext as createCoreMockContext,
  getEnrichment,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyzeResult } from '@/services/openalex/types.js';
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
import { bulletTree, nodeTypes, nonAutolinks, renderedText } from '../../../helpers/markdown.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';
import { quotedNotice, textOf } from '../../../helpers/tool-result.js';

const mockAnalyze = vi.fn<() => Promise<AnalyzeResult>>();

vi.mock('@/services/openalex/openalex-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/openalex/openalex-service.js')>();
  return { ...actual, getOpenAlexService: () => ({ analyze: mockAnalyze }) };
});

const { analyzeTrendsTool } = await import('@/mcp-server/tools/definitions/analyze-trends.tool.js');

const createMockContext = (options?: Parameters<typeof createCoreMockContext>[0]) =>
  createCoreMockContext({ ...options, errors: analyzeTrendsTool.errors });

describe('analyzeTrendsTool', () => {
  it('uses the applied limit for a filled aggregation page and retains country guidance', async () => {
    mockAnalyze.mockResolvedValue({
      meta: { count: 200, groups_count: 200, next_cursor: null },
      groups: Array.from({ length: 200 }, (_, n) => ({
        key: String(n),
        key_display_name: null,
        count: 1,
      })),
    });
    const result = await runToolContract(analyzeTrendsTool, {
      entity_type: 'works',
      group_by: 'authorships.countries',
      per_page: 250,
    });
    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('using per_page 200');
    expect(notice).toContain('Showing the top 200 groups by count');
    expect(notice).toContain('first 100 authorships');
    expect(
      result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
    ).toContain(notice);
  });

  it('clamps an oversized page and joins the empty-result notice on both surfaces', async () => {
    mockAnalyze.mockResolvedValue({
      meta: { count: 0, groups_count: 0, next_cursor: null },
      groups: [],
    });
    const result = await runToolContract(analyzeTrendsTool, {
      entity_type: 'works',
      group_by: 'publication_year',
      per_page: 250,
    });
    expect(result.isError).toBeFalsy();
    expect(mockAnalyze).toHaveBeenCalledWith(
      expect.objectContaining({ perPage: 200 }),
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining(
        'per_page 250 exceeds the maximum of 200; using per_page 200.',
      ),
    });
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('per_page 250 exceeds the maximum of 200; using per_page 200.');
    expect(text).toContain('No groups returned');
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('error contract', () => {
    /**
     * The 400 family is thrown through the `invalidParams` factory, so a contract entry
     * declaring `ValidationError` advertises a code the caller never receives.
     */
    it('declares InvalidParams for every reason the 400 family delivers (gh #53)', () => {
      const upstream400Reasons = [
        'comma_in_filter_value',
        'upstream_invalid_params',
        'upstream_invalid_id_value',
        'upstream_ungroupable_group_by',
        'upstream_invalid_params_other',
      ];
      for (const reason of upstream400Reasons) {
        const entry = analyzeTrendsTool.errors?.find((e) => e.reason === reason);
        expect(entry, `${reason} missing from the contract`).toBeDefined();
        expect(entry?.code, `${reason} declares the wrong code`).toBe(
          JsonRpcErrorCode.InvalidParams,
        );
      }
    });

    it('declares the budget entry non-retryable and the throttle entry retryable (gh #54)', () => {
      const budget = analyzeTrendsTool.errors?.find(
        (e) => e.reason === 'upstream_budget_exhausted',
      );
      const throttle = analyzeTrendsTool.errors?.find((e) => e.reason === 'rate_limited');
      expect(budget?.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(budget?.retryable).toBe(false);
      expect(throttle?.retryable).toBe(true);
    });

    it('points an invalid-ID-value 400 at openalex_resolve_name (gh #49)', async () => {
      mockAnalyze.mockRejectedValue(
        invalidParams("'Albert' is not a valid OpenAlex ID.", {
          reason: 'upstream_invalid_id_value',
        }),
      );

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_year',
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
  });

  const sampleResult: AnalyzeResult = {
    meta: { count: 50000, groups_count: 3, next_cursor: null },
    groups: [
      { key: '2024', key_display_name: '2024', count: 20000 },
      { key: '2023', key_display_name: '2023', count: 18000 },
      { key: '2022', key_display_name: '2022', count: 12000 },
    ],
  };

  it('calls analyze with correct params', async () => {
    mockAnalyze.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = analyzeTrendsTool.input.parse({
      entity_type: 'works',
      group_by: 'publication_year',
    });

    const result = await analyzeTrendsTool.handler(input, ctx);

    expect(mockAnalyze).toHaveBeenCalledWith(
      {
        entityType: 'works',
        groupBy: 'publication_year',
        filters: undefined,
        includeUnknown: false,
        perPage: 200,
        cursor: undefined,
      },
      ctx,
    );
    expect(result.groups).toHaveLength(3);
    expect(result.meta.count).toBe(50000);
  });

  it('threads per_page through to the service', async () => {
    mockAnalyze.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = analyzeTrendsTool.input.parse({
      entity_type: 'works',
      group_by: 'publication_year',
      per_page: 25,
    });

    await analyzeTrendsTool.handler(input, ctx);

    expect(mockAnalyze).toHaveBeenCalledWith(expect.objectContaining({ perPage: 25 }), ctx);
  });

  it('admits oversized positive pages while rejecting zero', () => {
    expect(() =>
      analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'publication_year',
        per_page: 201,
      }),
    ).not.toThrow();
    expect(() =>
      analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'publication_year',
        per_page: 0,
      }),
    ).toThrow();
  });

  it('passes filters and includeUnknown', async () => {
    mockAnalyze.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = analyzeTrendsTool.input.parse({
      entity_type: 'works',
      group_by: 'oa_status',
      filters: { 'primary_topic.field.id': 'F12345' },
      include_unknown: true,
    });

    await analyzeTrendsTool.handler(input, ctx);

    expect(mockAnalyze).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: { 'primary_topic.field.id': 'F12345' },
        includeUnknown: true,
      }),
      ctx,
    );
  });

  it('passes cursor for pagination', async () => {
    mockAnalyze.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = analyzeTrendsTool.input.parse({
      entity_type: 'works',
      group_by: 'publication_year',
      cursor: 'page2',
    });

    await analyzeTrendsTool.handler(input, ctx);

    expect(mockAnalyze).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'page2' }), ctx);
  });

  it('threads order through to the service', async () => {
    mockAnalyze.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = analyzeTrendsTool.input.parse({
      entity_type: 'works',
      group_by: 'primary_topic.field.id',
      order: 'key',
    });

    await analyzeTrendsTool.handler(input, ctx);

    expect(mockAnalyze).toHaveBeenCalledWith(expect.objectContaining({ order: 'key' }), ctx);
  });

  it('passes order: undefined when not supplied', async () => {
    mockAnalyze.mockResolvedValue(sampleResult);
    const ctx = createMockContext();
    const input = analyzeTrendsTool.input.parse({
      entity_type: 'works',
      group_by: 'publication_year',
    });

    await analyzeTrendsTool.handler(input, ctx);

    expect(mockAnalyze).toHaveBeenCalledWith(expect.objectContaining({ order: undefined }), ctx);
  });

  /**
   * A blank `group_by` was dropped by a truthiness check, so OpenAlex answered with its plain
   * list shape and the tool reported a successful aggregation of zero groups over the whole
   * catalog. Rejecting it at the schema keeps the mistake from reaching upstream. (gh #69)
   */
  it.each(['', '   ', '\t\n '])(
    'rejects a blank group_by %j before any upstream call (gh #69)',
    (groupBy) => {
      expect(() =>
        analyzeTrendsTool.input.parse({ entity_type: 'works', group_by: groupBy, per_page: 1 }),
      ).toThrow();
    },
  );

  it('declares upstream_missing_group_by so its recovery reaches the caller (gh #69)', () => {
    const entry = analyzeTrendsTool.errors?.find((e) => e.reason === 'upstream_missing_group_by');
    expect(entry?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(entry?.thrownBy).toBe('service');
  });

  it('defaults include_unknown to false', () => {
    const input = analyzeTrendsTool.input.parse({
      entity_type: 'works',
      group_by: 'publication_year',
    });
    expect(input.include_unknown).toBe(false);
  });

  describe('enrichment', () => {
    it('carries the budget reading the service writes through to structuredContent', () => {
      // The service populates `budget` from the OpenAlex rate-limit headers via ctx.enrich.
      // structuredContent is built as output.extend(enrichment), which silently strips any
      // field the tool did not declare.
      const budget = { costUsd: 0.0001, remainingUsd: 0.0688, resetsInSeconds: 5554 };
      const structured = analyzeTrendsTool.output
        .extend(analyzeTrendsTool.enrichment!)
        .parse({ ...sampleResult, echo: 'entity_type=works', totalCount: 50000, budget });

      expect(structured.budget).toEqual(budget);
      expect(analyzeTrendsTool.enrichmentTrailer?.budget?.render?.(budget)).toContain(
        '$0.0688 left today',
      );
    });

    it('populates echo and totalCount on success', async () => {
      mockAnalyze.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'oa_status',
        filters: { 'authorships.institutions.country_code': 'us' },
        include_unknown: true,
      });

      await analyzeTrendsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(50000);
      expect(enrichment.echo).toContain('entity_type=works');
      expect(enrichment.echo).toContain('group_by="oa_status"');
      expect(enrichment.echo).toContain('filters={"authorships.institutions.country_code":"us"}');
      expect(enrichment.echo).toContain('include_unknown=true');
      expect(enrichment.notice).toBeUndefined();
    });

    it('sets notice when no groups are returned', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 0, groups_count: 0, next_cursor: null },
        groups: [],
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'type',
        filters: { x: 'y' },
      });

      await analyzeTrendsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(0);
      expect(enrichment.notice).toMatch(/No groups/i);
    });

    it('does not set notice when groups are present but page is not full', async () => {
      mockAnalyze.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'publication_year',
      });

      await analyzeTrendsTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('sets truncation notice when page is filled to per_page limit', async () => {
      // Create a result with exactly per_page=4 groups (page full)
      const groups = Array.from({ length: 4 }, (_, i) => ({
        key: `k${i}`,
        key_display_name: `Key ${i}`,
        count: 100 - i * 10,
      }));
      mockAnalyze.mockResolvedValue({
        meta: { count: 5000, groups_count: 4, next_cursor: null },
        groups,
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'primary_topic.field.id',
        per_page: 4,
      });

      await analyzeTrendsTool.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('top 4 groups by count');
      expect(enrichment.notice).toContain('Smallest shown has count = 70');
      expect(enrichment.notice).toContain('order: "key"');
    });

    it('does not set truncation notice when groups count is less than per_page', async () => {
      // 3 groups returned but per_page=10 — page not full
      mockAnalyze.mockResolvedValue({
        meta: { count: 500, groups_count: 3, next_cursor: null },
        groups: [
          { key: 'a', key_display_name: 'A', count: 300 },
          { key: 'b', key_display_name: 'B', count: 150 },
          { key: 'c', key_display_name: 'C', count: 50 },
        ],
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'type',
        per_page: 10,
      });

      await analyzeTrendsTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('emits a key-order pagination notice (not the count-bound one) on order:"key" with a next_cursor', async () => {
      // Page filled to per_page in key-ascending mode with more pages to come (#41).
      const groups = Array.from({ length: 5 }, (_, i) => ({
        key: `${1990 + i}`,
        key_display_name: `${1990 + i}`,
        count: 10 + i,
      }));
      mockAnalyze.mockResolvedValue({
        meta: { count: 5000, groups_count: 5, next_cursor: 'nxt-key' },
        groups,
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'publication_year',
        order: 'key',
        per_page: 5,
      });

      await analyzeTrendsTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      expect(notice).toBeDefined();
      expect(notice).toContain('key-ascending order');
      expect(notice).toContain('next_cursor');
      // The count-bound wording from #37 must not appear in key-order mode (#41).
      expect(notice).not.toMatch(/by count/);
      expect(notice).not.toMatch(/omitted group/);
    });

    it('keeps the stop guidance on order:"key" when no next_cursor is supplied (gh #108)', async () => {
      const groups = Array.from({ length: 5 }, (_, i) => ({
        key: `${1990 + i}`,
        key_display_name: `${1990 + i}`,
        count: 10 + i,
      }));
      mockAnalyze.mockResolvedValue({
        meta: { count: 5000, groups_count: 5, next_cursor: null },
        groups,
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'publication_year',
        order: 'key',
        per_page: 5,
      });

      await analyzeTrendsTool.handler(input, ctx);
      expect(getEnrichment(ctx).notice).toContain('short or empty');
    });

    it('still emits the count-bound notice when order is explicitly "count" and the page is full', async () => {
      const groups = Array.from({ length: 4 }, (_, i) => ({
        key: `k${i}`,
        key_display_name: `Key ${i}`,
        count: 100 - i * 10,
      }));
      mockAnalyze.mockResolvedValue({
        meta: { count: 5000, groups_count: 4, next_cursor: null },
        groups,
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'primary_topic.field.id',
        order: 'count',
        per_page: 4,
      });

      await analyzeTrendsTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('top 4 groups by count');
      expect(notice).toContain('order: "key"');
    });
  });

  describe('upstream 400 recovery (gh #43)', () => {
    it('carries the ungroupable-group_by reason and recovery from the service', async () => {
      mockAnalyze.mockRejectedValue(
        invalidParams('Cannot group by date, number, or search fields.', {
          reason: 'upstream_ungroupable_group_by',
        }),
      );

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_date',
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'upstream_ungroupable_group_by',
            recovery: {
              hint: expect.stringMatching(/openalex_describe_fields\(entity_type, "group_by"\)/),
            },
          },
        },
      });
    });

    it('carries the neutral other-400 reason and recovery from the service', async () => {
      mockAnalyze.mockRejectedValue(
        invalidParams('Invalid cursor value provided.', {
          reason: 'upstream_invalid_params_other',
        }),
      );

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'type',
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
  });

  /**
   * A wildcard OpenAlex refuses in a `.search` filter reaches the caller under its own reason
   * with this tool's recovery, through the real service against a verbatim upstream body
   * (2026-11-10). The classification table lives in the service suite. (gh #134)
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
      const declared = analyzeTrendsTool.errors?.find((e) => e.reason === reason);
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
      mockAnalyze.mockImplementation((...args: unknown[]) =>
        service.analyze(...(args as Parameters<typeof service.analyze>)),
      );

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_year',
        filters: { 'title.search': value },
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message,
          data: { reason, upstreamMessage: message, recovery: { hint: declared?.recovery } },
        },
      });
      const text = renderedText(
        (result.content ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      );
      expect(text).toContain(message);
      expect(text).toContain(`Recovery: ${declared?.recovery}`);
      expect(text).toContain(reason);
    });
  });

  /**
   * A zero-group page on a cursor continuation is a finished key-ascending traversal, not a
   * filter set that grouped nothing — the remove-filters advice there names filters that are
   * already doing their job. (gh #74)
   */
  describe('exhausted pages (gh #74)', () => {
    const renderedText = (blocks: { type: string; text?: string }[] | undefined) =>
      (blocks ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

    /** Terminal key-ascending page: population count unchanged from page 1, no groups. */
    const terminalCursorPage: AnalyzeResult = {
      meta: { count: 4782, groups_count: 0, next_cursor: null },
      groups: [],
    };

    it('replaces the broadening advice on a cursor continuation, on both surfaces', async () => {
      mockAnalyze.mockResolvedValue(terminalCursorPage);

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_year',
        filters: { publication_year: '2024-2025', 'primary_topic.id': 'T10398' },
        order: 'key',
        per_page: 2,
        cursor: 'second-page',
      });

      expect(result.isError).toBeFalsy();
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('Pagination exhausted');
      expect(notice).not.toContain('No groups returned for');
      const rendered = renderedText(result.content);
      expect(rendered).toContain('Pagination exhausted');
      expect(rendered).not.toContain('No groups returned for');
    });

    it('leaves echo, totalCount, and groups_count untouched on the exhausted branch', async () => {
      mockAnalyze.mockResolvedValue(terminalCursorPage);
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'publication_year',
        order: 'key',
        per_page: 2,
        cursor: 'second-page',
      });

      const output = await analyzeTrendsTool.handler(input, ctx);

      expect(output.meta.count).toBe(4782);
      expect(output.meta.groups_count).toBe(0);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalCount).toBe(4782);
      expect(enrichment.echo).toContain('group_by="publication_year"');
    });

    it('keeps the broadening advice for an all-values-unknown first page', async () => {
      // count > 0 with zero groups on page 1: every matched entity is null for the grouped
      // field and include_unknown is false. Not exhaustion — the advice still fits.
      mockAnalyze.mockResolvedValue({
        meta: { count: 4782, groups_count: 0, next_cursor: null },
        groups: [],
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'grants.funder',
      });

      await analyzeTrendsTool.handler(input, ctx);

      const { notice } = getEnrichment(ctx);
      expect(notice).toContain('No groups returned for');
      expect(notice).not.toContain('Pagination exhausted');
    });

    it('keeps the broadening advice on a first page opened with cursor "*"', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 0, groups_count: 0, next_cursor: null },
        groups: [],
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_year',
        cursor: '*',
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      for (const surface of [notice, renderedText(result.content)]) {
        expect(surface).toContain('No groups returned for');
        expect(surface).not.toContain('Pagination exhausted');
      }
    });

    // gh #150 counts top-level groups only; gh #161 reconciles it to groups.length on this page.
    it('describes groups_count as the top-level groups on the page', () => {
      expect(analyzeTrendsTool.output.shape.meta.shape.groups_count.description).toBe(
        'Number of top-level groups returned on this page (equals groups.length); the nested groups of a multi-field group_by are not counted.',
      );
    });
  });

  /**
   * A blank `cursor` is a form client's first call, not a continuation: the parameter's presence
   * must not select key order or turn a genuine zero-group first call into an exhausted walk.
   * (gh #80, gh #199)
   */
  describe('blank cursor (gh #80)', () => {
    it('reads a blank cursor as the first page, whose empty result is no match', async () => {
      const args = { entity_type: 'works', group_by: 'publication_year', per_page: 2 } as const;
      mockAnalyze.mockResolvedValue({
        meta: { count: 0, groups_count: 0, next_cursor: null },
        groups: [],
      });

      const first = await runToolContract(analyzeTrendsTool, args);
      const blank = await runToolContract(analyzeTrendsTool, { ...args, cursor: '' });
      const later = await runToolContract(analyzeTrendsTool, { ...args, cursor: 'IlsxMDBd' });

      expect(blank.structuredContent).toEqual(first.structuredContent);
      expect(blank.content).toEqual(first.content);
      const notice = (result: typeof first) =>
        (result.structuredContent as { notice?: string }).notice;
      expect(notice(blank)).not.toContain('Pagination exhausted');
      expect(notice(later)).toContain('Pagination exhausted');
    });
  });

  /**
   * `rank_by` ranks groups by a statistic of a number field. The sort and the metric lift are
   * tabled at the service seam; these prove the tool's wiring — the two declared refusals before
   * any request, the echo, the ranking notice, and `format()` — one case per side of each branch.
   * (gh #151)
   */
  describe('rank_by (gh #151)', () => {
    const noticeOf = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { notice?: string }).notice;
    const formatted = (result: AnalyzeResult) =>
      ((analyzeTrendsTool.format?.(result) ?? [])[0] as { type: 'text'; text: string }).text;
    const SUM = { field: 'cited_by_count', stat: 'sum' } as const;
    type Ranked = AnalyzeResult['groups'][number];
    const group = (
      key: string,
      count: number,
      value: number | null,
      name = 'sum_cited_by_count',
      groups?: Ranked[],
    ): Ranked => ({
      key,
      key_display_name: key,
      count,
      metric: { name, value },
      ...(groups ? { groups } : {}),
    });

    it.each([
      ['order "count"', { order: 'count' }, 'rank_by_with_order'],
      ['order "key"', { order: 'key' }, 'rank_by_with_order'],
      ['a cursor', { cursor: 'IjE0MDAi' }, 'rank_by_with_cursor'],
    ] as const)(
      'rejects rank_by beside %s before any request, on both surfaces',
      async (_label, extra, reason) => {
        mockAnalyze.mockResolvedValue(sampleResult);
        const declared = analyzeTrendsTool.errors?.find((e) => e.reason === reason);
        expect(declared, `${reason} missing from the contract`).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
        });

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year',
          rank_by: SUM,
          ...extra,
        });

        expect(result.isError).toBe(true);
        expect(mockAnalyze).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason, recovery: { hint: declared?.recovery } },
          },
        });
        const text = renderedText(textOf(result));
        expect(text).toContain(reason);
        expect(text).toContain(`Recovery: ${declared?.recovery}`);
      },
    );

    it('threads a trimmed rank_by to the service as rankBy', async () => {
      mockAnalyze.mockResolvedValue(sampleResult);
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'publication_year',
        rank_by: { field: ' cited_by_count ', stat: 'sum' },
      });

      await analyzeTrendsTool.handler(input, ctx);

      expect(mockAnalyze).toHaveBeenCalledWith(
        expect.objectContaining({ rankBy: SUM, order: undefined, cursor: undefined }),
        ctx,
      );
    });

    it.each([
      { field: 'cited_by_count', stat: 'stddev' },
      { field: '   ', stat: 'sum' },
      { field: 'cited_by_count' },
    ])('rejects rank_by %j at the schema', (rankBy) => {
      expect(() =>
        analyzeTrendsTool.input.parse({ entity_type: 'works', group_by: 'type', rank_by: rankBy }),
      ).toThrow();
    });

    const FULL_BOUNDED =
      'Showing the top 3 groups by sum_cited_by_count, descending; a ranked page has no continuation, so lower-ranked groups are not returned. Lowest shown has sum_cited_by_count = 1350; any omitted group has sum_cited_by_count ≤ 1350. Narrow with `filters` or raise `per_page` (max 200).';

    /**
     * Under mean and min OpenAlex lists null groups first, so a page that reaches a value has shown
     * them all, and every group past it has a value; a sum is never null. (live, 2026-12-05)
     */
    it('bounds a full page led by null values by its last value, on both surfaces', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 6843, groups_count: 3, next_cursor: null },
        groups: [
          group('a', 1, null, 'mean_fwci'),
          group('b', 1, null, 'mean_fwci'),
          group('c', 1, 1.5, 'mean_fwci'),
        ],
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'authorships.institutions.lineage',
        rank_by: { field: 'fwci', stat: 'mean' },
        per_page: 3,
      });

      const bound = 'Lowest shown has mean_fwci = 1.5; any omitted group has mean_fwci ≤ 1.5.';
      expect(noticeOf(result)).toContain(bound);
      expect(textOf(result)).toContain(bound);
      expect(textOf(result).split('\n')[0]).toContain('ranked by mean_fwci, descending');
    });

    it.each([
      [
        'a full page bounded by its last value',
        SUM,
        'authorships.institutions.lineage',
        [group('a', 75, 2090), group('b', 28, 1651), group('c', 73, 1350)],
        FULL_BOUNDED,
      ],
      [
        'a full page whose last value is null',
        { field: 'fwci', stat: 'max' },
        'authorships.institutions.lineage',
        [
          group('a', 1, 9.5, 'max_fwci'),
          group('b', 1, 2, 'max_fwci'),
          group('c', 1, null, 'max_fwci'),
        ],
        'Showing the top 3 groups by max_fwci, descending; a ranked page has no continuation, so lower-ranked groups are not returned. The last group shown has a null max_fwci, after the groups with a value, so the omitted groups have no value either. Narrow with `filters` or raise `per_page` (max 200).',
      ],
      [
        'a full page under max bounded by its last value',
        { field: 'fwci', stat: 'max' },
        'authorships.institutions.lineage',
        [
          group('a', 1, 9.5, 'max_fwci'),
          group('b', 1, 2, 'max_fwci'),
          group('c', 1, 1.5, 'max_fwci'),
        ],
        'Showing the top 3 groups by max_fwci, descending; a ranked page has no continuation, so lower-ranked groups are not returned. Lowest shown has max_fwci = 1.5; any omitted group has max_fwci ≤ 1.5 or null. Narrow with `filters` or raise `per_page` (max 200).',
      ],
      [
        'a full page led by null values',
        { field: 'fwci', stat: 'mean' },
        'authorships.institutions.lineage',
        [
          group('a', 1, null, 'mean_fwci'),
          group('b', 1, null, 'mean_fwci'),
          group('c', 1, 1.5, 'mean_fwci'),
        ],
        'Showing the top 3 groups by mean_fwci, descending; a ranked page has no continuation, so lower-ranked groups are not returned. The first 2 groups have a null mean_fwci: under mean, OpenAlex lists groups without a value ahead of every value. Lowest shown has mean_fwci = 1.5; any omitted group has mean_fwci ≤ 1.5. Narrow with `filters` or raise `per_page` (max 200).',
      ],
      [
        'a full page tied at one value',
        { field: 'summary_stats.h_index', stat: 'sum' },
        'type',
        [
          group('archive', 99, 0, 'sum_summary_stats_h_index'),
          group('company', 8, 0, 'sum_summary_stats_h_index'),
          group('education', 1, 0, 'sum_summary_stats_h_index'),
        ],
        "Every group on this page has sum_summary_stats_h_index = 0, so they tie and come back in OpenAlex's key order, not ranked by it. OpenAlex sums a field it does not aggregate as 0 on every group, so this 0 may not be a real total. Pass the same field and stat in `measures` too for the real one. A ranked page has no continuation; any omitted group has sum_summary_stats_h_index ≤ 0. Narrow with `filters` or raise `per_page` (max 200).",
      ],
      [
        'a full page under max tied at one value',
        { field: 'publication_year', stat: 'max' },
        'type',
        [
          group('article', 9, 2027, 'max_publication_year'),
          group('book', 3, 2027, 'max_publication_year'),
          group('dataset', 2, 2027, 'max_publication_year'),
        ],
        "Every group on this page has max_publication_year = 2027, so they tie and come back in OpenAlex's key order, not ranked by it. A ranked page has no continuation; any omitted group has max_publication_year ≤ 2027 or null. Narrow with `filters` or raise `per_page` (max 200).",
      ],
      [
        'a short page tied at a nonzero value',
        { field: 'publication_year', stat: 'max' },
        'type',
        [
          group('article', 9, 2027, 'max_publication_year'),
          group('book', 3, 2027, 'max_publication_year'),
        ],
        "Every group on this page has max_publication_year = 2027, so they tie and come back in OpenAlex's key order, not ranked by it.",
      ],
      [
        'nested lists holding only null values',
        { field: 'fwci', stat: 'mean' },
        'publication_year,type',
        [
          group('2023', 9, 0.79, 'mean_fwci', [
            group('t0', 5, null, 'mean_fwci'),
            group('t1', 3, null, 'mean_fwci'),
            group('t2', 1, null, 'mean_fwci'),
          ]),
          group('2022', 8, 0.75, 'mean_fwci', [
            group('t0', 5, null, 'mean_fwci'),
            group('t2', 3, 0.5, 'mean_fwci'),
          ]),
          group('2021', 7, 0.7, 'mean_fwci', [group('t3', 7, null, 'mean_fwci')]),
        ],
        "Showing the top 3 groups by mean_fwci, descending; a ranked page has no continuation, so lower-ranked groups are not returned. Lowest shown has mean_fwci = 0.7; any omitted top-level group has mean_fwci ≤ 0.7. Each nested level is also ranked by mean_fwci and capped at per_page (3), so a nested list of 3 groups may omit lower-ranked ones. 2 nested lists hold only groups with a null mean_fwci, in OpenAlex's key order, not ranked by it. Under mean, OpenAlex lists groups without a value first, so a full one may leave out groups that have a value. Narrow with `filters` or raise `per_page` (max 200).",
      ],
      [
        'a short page',
        SUM,
        'authorships.institutions.lineage',
        [group('a', 75, 2090), group('b', 28, 1651)],
        undefined,
      ],
      [
        'a short top level holding a full nested list',
        SUM,
        'publication_year,type',
        [
          group('2022', 9, 30, undefined, [
            group('t0', 5, 20),
            group('t1', 3, 7),
            group('t2', 1, 3),
          ]),
        ],
        'Each nested level is ranked by sum_cited_by_count and capped at per_page (3), so a nested list of 3 groups may omit lower-ranked ones. Narrow with `filters` or raise `per_page` (max 200).',
      ],
      [
        'a full top level over nested lists',
        SUM,
        'publication_year,type',
        [
          group('2022', 9, 30, undefined, [group('t0', 9, 30)]),
          group('2023', 8, 20, undefined, [group('t0', 8, 20)]),
          group('2021', 7, 10, undefined, []),
        ],
        'Showing the top 3 groups by sum_cited_by_count, descending; a ranked page has no continuation, so lower-ranked groups are not returned. Lowest shown has sum_cited_by_count = 10; any omitted top-level group has sum_cited_by_count ≤ 10. Each nested level is also ranked by sum_cited_by_count and capped at per_page (3), so a nested list of 3 groups may omit lower-ranked ones. Narrow with `filters` or raise `per_page` (max 200).',
      ],
    ] as const)(
      'notices %s with the ranking, never the count bound, on both surfaces',
      async (_label, rankBy, groupBy, groups, expected) => {
        mockAnalyze.mockResolvedValue({
          meta: { count: 6843, groups_count: groups.length, next_cursor: null },
          groups: [...groups],
        });

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: groupBy,
          rank_by: rankBy,
          per_page: 3,
        });

        expect(result.isError).toBeFalsy();
        expect(noticeOf(result)).toBe(expected);
        if (expected !== undefined) expect(textOf(result)).toContain(expected);
        expect(textOf(result)).not.toContain('by count');
      },
    );

    /**
     * Under mean, min, and max OpenAlex returns null for a group none of whose entities has a
     * value — on every group for a field it does not aggregate — and serves tied groups in key order, so a page whose groups are
     * all null is not a ranking. The groups and counts stay; the ranking claim goes on both
     * surfaces. Under mean and min OpenAlex lists null groups ahead of every value, so a full page
     * of them may hide the groups that have one; under max it lists them last. (live, 2026-12-05)
     */
    const NOT_RANKED =
      "OpenAlex returned no max_summary_stats_h_index value for any group on this page, so the groups are not ranked by it: they come back in OpenAlex's key order.";
    /** `measures` computes the fields a ranking alone gets no value for. (live, 2026-12-29) */
    const TO_MEASURE =
      'A ranking alone gets no mean, min, or max of some fields, and a sum of 0. Pass the same field and stat in `measures` too, which computes them.';
    it.each([
      [
        'a short page',
        { field: 'summary_stats.h_index', stat: 'max' },
        'max_summary_stats_h_index',
        2,
        `${NOT_RANKED} ${TO_MEASURE}`,
      ],
      [
        'a full page under max',
        { field: 'summary_stats.h_index', stat: 'max' },
        'max_summary_stats_h_index',
        3,
        `${NOT_RANKED} ${TO_MEASURE}`,
      ],
      [
        'a full page under mean',
        { field: 'fwci', stat: 'mean' },
        'mean_fwci',
        3,
        "OpenAlex returned no mean_fwci value for any group on this page, so the groups are not ranked by it: they come back in OpenAlex's key order. Under mean, OpenAlex lists groups without a value ahead of every value, so groups that have one may follow past per_page (3). Pass the same field and stat in `measures` too: that lists groups without a value last, and computes some fields a ranking alone does not.",
      ],
      [
        'a short page under min',
        { field: 'fwci', stat: 'min' },
        'min_fwci',
        1,
        `OpenAlex returned no min_fwci value for any group on this page, so the groups are not ranked by it: they come back in OpenAlex's key order. ${TO_MEASURE}`,
      ],
    ] as const)(
      'withdraws the ranking from %s whose groups all lack the statistic, on both surfaces',
      async (_label, rankBy, name, size, expected) => {
        const groups = ['archive', 'company', 'education']
          .slice(0, size)
          .map((key, n) => group(key, 10 - n, null, name));
        mockAnalyze.mockResolvedValue({
          meta: { count: 150871, groups_count: groups.length, next_cursor: null },
          groups,
        });

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'institutions',
          group_by: 'type',
          rank_by: rankBy,
          per_page: 3,
        });

        expect(result.isError).toBeFalsy();
        expect((result.structuredContent as AnalyzeResult).groups).toEqual(groups);
        expect(noticeOf(result)).toBe(expected);
        const text = textOf(result);
        expect(text).toContain(expected);
        expect(text.split('\n')[0]).toBe(
          `150871 total entities across ${size} groups on this page, not ranked (no group has a ${name} value):`,
        );
        for (const surface of [noticeOf(result) ?? '', text]) {
          expect(surface).not.toContain(`ranked by ${name}, descending`);
          expect(surface).not.toContain('Showing the top');
          expect(surface).not.toContain('Lowest shown');
        }
      },
    );

    it('describes the order of an unranked page, a true/false field included', () => {
      expect(analyzeTrendsTool.input.shape.rank_by.description).toContain(
        'such a page comes back in key order (true, then false, on a boolean field)',
      );
      expect(analyzeTrendsTool.enrichment?.notice.description).toContain(
        'the page is in key order, or true then false on a boolean field)',
      );
    });

    /**
     * OpenAlex returns an unranked true/false field as true then false, which is not key order.
     * (live, 2026-12-14: works `is_oa` by `apc_paid.value_usd` mean and sum)
     */
    it.each([
      [
        'mean',
        null,
        `OpenAlex returned no mean_apc_paid_value_usd value for any group on this page, so the groups are not ranked by it. ${TO_MEASURE}`,
      ],
      [
        'sum',
        0,
        'Every group on this page has sum_apc_paid_value_usd = 0, so they tie and are not ranked by it. OpenAlex sums a field it does not aggregate as 0 on every group, so this 0 may not be a real total. Pass the same field and stat in `measures` too for the real one.',
      ],
    ] as const)(
      'claims no order for a true/false field whose groups share one %s',
      async (stat, value, expected) => {
        const name = `${stat}_apc_paid_value_usd`;
        mockAnalyze.mockResolvedValue({
          meta: { count: 299696802, groups_count: 2, next_cursor: null },
          groups: [group('true', 117473792, value, name), group('false', 182223010, value, name)],
        });

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'is_oa',
          rank_by: { field: 'apc_paid.value_usd', stat },
        });

        expect(noticeOf(result)).toBe(expected);
        expect(textOf(result)).toContain(expected);
        expect(textOf(result)).not.toContain('key order');
      },
    );

    it('names the tie in the heading in place of the ranking', () => {
      expect(
        formatted({
          meta: { count: 150871, groups_count: 2, next_cursor: null },
          groups: [
            group('archive', 99, 0, 'sum_summary_stats_h_index'),
            group('company', 8, 0, 'sum_summary_stats_h_index'),
          ],
        }).split('\n')[0],
      ).toBe(
        '150871 total entities across 2 groups on this page, not ranked (every group has sum_summary_stats_h_index 0):',
      );
    });

    it('withdraws the ranking from every level when the top-level groups all lack the statistic', () => {
      const output = formatted({
        meta: { count: 2808, groups_count: 1, next_cursor: null },
        groups: [
          group('2023', 1395, null, 'mean_apc_paid_value_usd', [
            group('t0', 1000, null, 'mean_apc_paid_value_usd'),
          ]),
        ],
      });
      expect(output.split('\n')[0]).toBe(
        '2808 total entities across 1 top-level groups on this page, not ranked (no group has a mean_apc_paid_value_usd value):',
      );
    });

    it('echoes rank_by, JSON-encoded, and no order', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 6843, groups_count: 1, next_cursor: null },
        groups: [group('a', 75, 2090)],
      });
      const ctx = createMockContext();
      const input = analyzeTrendsTool.input.parse({
        entity_type: 'works',
        group_by: 'authorships.institutions.lineage',
        rank_by: SUM,
      });

      await analyzeTrendsTool.handler(input, ctx);

      expect(getEnrichment(ctx).echo).toBe(
        'entity_type=works | group_by="authorships.institutions.lineage" | rank_by={"field":"cited_by_count","stat":"sum"}',
      );
    });

    it('renders each metric beside its count, years kept in rank order, under a heading naming it', () => {
      expect(
        formatted({
          meta: { count: 2808, groups_count: 3, next_cursor: null },
          groups: [
            group('2020', 1200, 20700),
            group('2022', 1413, 14470.5),
            group('2021', 1300, 0),
          ],
        }),
      ).toBe(
        '2808 total entities across 3 groups on this page, ranked by sum_cited_by_count, descending:\n\n2020: 1200 · sum_cited_by_count 20700\n2022: 1413 · sum_cited_by_count 14470.5\n2021: 1300 · sum_cited_by_count 0',
      );
    });

    it('renders the metric on every nested bullet, null included', () => {
      const output = formatted({
        meta: { count: 2808, groups_count: 1, next_cursor: null },
        groups: [
          group('2023', 1395, 0.79, 'mean_fwci', [
            group('https://openalex.org/types/data-paper', 1, null, 'mean_fwci'),
            {
              key: 'https://openalex.org/types/unknown',
              key_display_name: 'unknown',
              count: 4,
              is_unknown: true,
              metric: { name: 'mean_fwci', value: 0.5 },
            },
          ]),
        ],
      });

      expect(output.split('\n')[0]).toBe(
        '2808 total entities across 1 top-level groups on this page, ranked by mean_fwci, descending:',
      );
      expect(bulletTree(output)).toEqual([
        {
          text: '2023: 1395 · mean_fwci 0.79',
          children: [
            { text: 'https://openalex.org/types/data-paper: 1 · mean_fwci null', children: [] },
            {
              text: 'unknown (no value; key https://openalex.org/types/unknown): 4 · mean_fwci 0.5',
              children: [],
            },
          ],
        },
      ]);
    });

    it('admits metric at every output level, a null value included', () => {
      const metric = { name: 'mean_fwci', value: null };
      const parse = (value: unknown) =>
        analyzeTrendsTool.output.safeParse({
          meta: { count: 1, groups_count: 1, next_cursor: null },
          groups: [
            {
              key: 'a',
              key_display_name: 'a',
              count: 1,
              metric,
              groups: [
                {
                  key: 'b',
                  key_display_name: 'b',
                  count: 1,
                  metric,
                  groups: [
                    { key: 'c', key_display_name: 'c', count: 1, metric: { ...metric, value } },
                  ],
                },
              ],
            },
          ],
        }).success;
      expect(parse(null)).toBe(true);
      expect(parse(1.5)).toBe(true);
      // The max of a date, which only a call with measures or a minimum size can rank by.
      expect(parse('2023-12-29')).toBe(true);
      expect(parse(true)).toBe(false);
    });

    /**
     * The acceptance calls through the real service against live fixtures (2026-12-05): the
     * measured T12543 ranking with and without rank_by, a two-field ranking whose nested means are
     * null, and awards ranked by summed amount_usd.
     */
    describe('through the real service', () => {
      const fetchMock = vi.fn<typeof fetch>();
      const urlOf = () => new URL(String(fetchMock.mock.lastCall?.[0]));

      beforeEach(async () => {
        fetchMock.mockReset();
        vi.stubGlobal('fetch', fetchMock);
        const actual = await vi.importActual<
          typeof import('@/services/openalex/openalex-service.js')
        >('@/services/openalex/openalex-service.js');
        actual.initOpenAlexService();
        const service = actual.getOpenAlexService();
        mockAnalyze.mockImplementation((...args: unknown[]) =>
          service.analyze(...(args as Parameters<typeof service.analyze>)),
        );
      });

      afterEach(() => vi.unstubAllGlobals());

      function reply(groups: unknown[], count: number) {
        fetchMock.mockImplementationOnce(async () =>
          Response.json({ meta: { count, groups_count: groups.length }, group_by: groups }),
        );
      }

      const T12543 = { 'primary_topic.id': 'T12543', publication_year: '2020..2024' };
      const institution = (id: string, name: string, count: number, sum?: number) => ({
        key: `https://openalex.org/${id}`,
        key_display_name: name,
        count,
        ...(sum === undefined ? {} : { sum_cited_by_count: sum }),
      });

      it('ranks the measured T12543 institutions by summed citations', async () => {
        reply(
          [
            institution('I28022161', 'King Saud University', 75, 2090.0),
            institution(
              'I122964287',
              'National Institute of Technology Tiruchirappalli',
              28,
              1651.0,
            ),
            institution('I1516879', 'Tarbiat Modares University', 28, 1606.0),
            institution('I88761825', 'Korea University of Science and Technology', 13, 1356.0),
            institution('I2799351866', 'Government of India', 73, 1350.0),
          ],
          6843,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'authorships.institutions.lineage',
          filters: T12543,
          rank_by: SUM,
          per_page: 5,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('sort')).toBe('cited_by_count.sum:desc');
        expect(urlOf().searchParams.has('cursor')).toBe(false);
        const structured = result.structuredContent as AnalyzeResult & { notice: string };
        expect(structured.groups.slice(0, 3)).toEqual([
          {
            key: 'https://openalex.org/I28022161',
            key_display_name: 'King Saud University',
            count: 75,
            metric: { name: 'sum_cited_by_count', value: 2090 },
          },
          {
            key: 'https://openalex.org/I122964287',
            key_display_name: 'National Institute of Technology Tiruchirappalli',
            count: 28,
            metric: { name: 'sum_cited_by_count', value: 1651 },
          },
          {
            key: 'https://openalex.org/I1516879',
            key_display_name: 'Tarbiat Modares University',
            count: 28,
            metric: { name: 'sum_cited_by_count', value: 1606 },
          },
        ]);
        const text = textOf(result);
        expect(text).toContain(
          'King Saud University (https://openalex.org/I28022161): 75 · sum_cited_by_count 2090\nNational Institute of Technology Tiruchirappalli (https://openalex.org/I122964287): 28 · sum_cited_by_count 1651',
        );
        for (const surface of [structured.notice, text]) {
          expect(surface).toContain('Showing the top 5 groups by sum_cited_by_count, descending');
          expect(surface).toContain('any omitted group has sum_cited_by_count ≤ 1350.');
          expect(surface).not.toContain('any omitted group has count');
        }
      });

      it('keeps the same call without rank_by in count order, carrying no metric', async () => {
        reply(
          [
            institution('I179420787', 'Indian Council of Agricultural Research', 85),
            institution('I28022161', 'King Saud University', 75),
            institution('I2799351866', 'Government of India', 73),
            institution('I165230279', 'Universitas Gadjah Mada', 62),
            institution('I4210134808', 'Ministry of Science and Technology', 58),
          ],
          6843,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'authorships.institutions.lineage',
          filters: T12543,
          per_page: 5,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.has('sort')).toBe(false);
        const structured = result.structuredContent as AnalyzeResult & { notice: string };
        expect(structured.groups[0]?.key_display_name).toBe(
          'Indian Council of Agricultural Research',
        );
        expect(structured.groups.every((g) => !('metric' in g))).toBe(true);
        expect(textOf(result)).not.toContain('·');
        expect(structured.notice).toBe(
          'Showing the top 5 groups by count. Smallest shown has count = 58; any omitted group has count ≤ 58. Narrow with `filters`, raise `per_page` (max 200), or enumerate all with `order: "key"`.',
        );
      });

      it('passes a null nested mean_fwci through on both surfaces of a two-field ranking', async () => {
        const nestedTypes = [
          {
            key: 'https://openalex.org/types/conference-abstract',
            key_display_name: 'conference-abstract',
            count: 22,
            mean_fwci: null,
          },
          {
            key: 'https://openalex.org/types/data-paper',
            key_display_name: 'data-paper',
            count: 1,
            mean_fwci: null,
          },
        ];
        reply(
          [
            {
              key: '2023',
              key_display_name: '2023',
              count: 1395,
              groups: nestedTypes,
              mean_fwci: 0.7949851140953027,
            },
            {
              key: '2022',
              key_display_name: '2022',
              count: 1413,
              groups: nestedTypes,
              mean_fwci: 0.7566690119885133,
            },
          ],
          2808,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year,type',
          filters: { 'primary_topic.id': 'T12543', publication_year: '2022..2023' },
          rank_by: { field: 'fwci', stat: 'mean' },
          per_page: 2,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('sort')).toBe('fwci.mean:desc');
        const groups = (result.structuredContent as AnalyzeResult).groups;
        expect(groups.map((g) => g.key)).toEqual(['2023', '2022']);
        for (const year of groups) {
          expect(year.metric).toEqual({ name: 'mean_fwci', value: expect.any(Number) });
          for (const type of year.groups ?? []) {
            expect(type.metric).toEqual({ name: 'mean_fwci', value: null });
          }
        }
        expect(bulletTree(textOf(result))).toEqual([
          {
            text: '2023: 1395 · mean_fwci 0.7949851140953027',
            children: [
              {
                text: 'conference-abstract (https://openalex.org/types/conference-abstract): 22 · mean_fwci null',
                children: [],
              },
              {
                text: 'data-paper (https://openalex.org/types/data-paper): 1 · mean_fwci null',
                children: [],
              },
            ],
          },
          {
            text: '2022: 1413 · mean_fwci 0.7566690119885133',
            children: [
              {
                text: 'conference-abstract (https://openalex.org/types/conference-abstract): 22 · mean_fwci null',
                children: [],
              },
              {
                text: 'data-paper (https://openalex.org/types/data-paper): 1 · mean_fwci null',
                children: [],
              },
            ],
          },
        ]);
        // Both nested lists hold only null types, which mean lists first: the types with an FWCI
        // (article, review) sit past per_page, and the notice says so on both surfaces.
        const nested =
          "2 nested lists hold only groups with a null mean_fwci, in OpenAlex's key order, not ranked by it. Under mean, OpenAlex lists groups without a value first, so a full one may leave out groups that have a value.";
        expect((result.structuredContent as { notice: string }).notice).toContain(nested);
        expect(textOf(result)).toContain(nested);
      });

      it('keeps the groups of an unaggregated field and withdraws the ranking on both surfaces', async () => {
        // institutions grouped by type, ranked by max summary_stats.h_index: null on every type.
        const types = ['archive', 'company', 'education', 'facility', 'funder'];
        reply(
          types.map((key, n) => ({
            key,
            key_display_name: key,
            count: [99, 9070, 25211, 15146, 12][n],
            max_summary_stats_h_index: null,
          })),
          150871,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'institutions',
          group_by: 'type',
          rank_by: { field: 'summary_stats.h_index', stat: 'max' },
          per_page: 5,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('sort')).toBe('summary_stats.h_index.max:desc');
        const structured = result.structuredContent as AnalyzeResult & { notice: string };
        expect(structured.groups.map((g) => [g.key, g.count, g.metric])).toEqual(
          types.map((key, n) => [
            key,
            [99, 9070, 25211, 15146, 12][n],
            { name: 'max_summary_stats_h_index', value: null },
          ]),
        );
        const text = textOf(result);
        for (const surface of [structured.notice, text]) {
          expect(surface).toContain(
            'OpenAlex returned no max_summary_stats_h_index value for any group on this page, so the groups are not ranked by it',
          );
          expect(surface).not.toContain('Showing the top 5 groups by');
        }
        expect(text.split('\n')[0]).not.toContain('ranked by');
      });

      it('answers a group_by OpenAlex returns no statistic for in count order, not as an outage', async () => {
        // authors grouped by last_known_institutions.continent, sort=works_count.sum:desc: OpenAlex
        // serves the plain count-order groups with no sum_works_count key on any of them.
        reply(
          [
            { key: 'unknown', key_display_name: 'unknown', count: 45446770 },
            { key: 'Q48', key_display_name: 'Asia', count: 23589194 },
            { key: 'Q46', key_display_name: 'Europe', count: 13397996 },
          ],
          99766568,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'authors',
          group_by: 'last_known_institutions.continent',
          rank_by: { field: 'works_count', stat: 'sum' },
          per_page: 3,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('sort')).toBe('works_count.sum:desc');
        const structured = result.structuredContent as AnalyzeResult & { notice: string };
        expect(structured.groups).toEqual([
          { key: 'unknown', key_display_name: 'unknown', count: 45446770 },
          { key: 'Q48', key_display_name: 'Asia', count: 23589194 },
          { key: 'Q46', key_display_name: 'Europe', count: 13397996 },
        ]);
        const notice =
          'OpenAlex returned no sum_works_count for this group_by, so the groups are not ranked by it: they come back in count order, with no metric. Pass the same field and stat in `measures` too to rank them by it.';
        expect(structured.notice).toBe(notice);
        const text = textOf(result);
        expect(text).toContain(notice);
        expect(text.split('\n')[0]).toBe('99766568 total entities across 3 groups on this page:');
        expect(text).not.toContain('·');
      });

      it('ranks awards by funder on summed amount_usd', async () => {
        reply(
          [
            {
              key: 'https://openalex.org/F4320306076',
              key_display_name: 'National Science Foundation',
              count: 693009,
              sum_amount_usd: 230144317705.94,
            },
            {
              key: 'https://openalex.org/F4320332162',
              key_display_name: 'Centers for Disease Control and Prevention',
              count: 90876,
              sum_amount_usd: 214702288780.97,
            },
          ],
          15376555,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'awards',
          group_by: 'funder.id',
          rank_by: { field: 'amount_usd', stat: 'sum' },
          per_page: 4,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().pathname).toBe('/awards');
        expect(urlOf().searchParams.get('sort')).toBe('amount_usd.sum:desc');
        expect((result.structuredContent as AnalyzeResult).groups[0]?.metric).toEqual({
          name: 'sum_amount_usd',
          value: 230144317705.94,
        });
        expect(textOf(result)).toContain(
          'National Science Foundation (https://openalex.org/F4320306076): 693009 · sum_amount_usd 230144317705.94',
        );
      });
    });
  });

  describe('format', () => {
    const text = (result: AnalyzeResult) => {
      const blocks = analyzeTrendsTool.format?.(result) ?? [];
      expect(blocks[0]).toHaveProperty('type', 'text');
      return (blocks[0] as { type: 'text'; text: string }).text;
    };

    it('formats groups with total count', () => {
      const output = text(sampleResult);
      expect(output).toContain('50000 total entities across 3 groups on this page');
      expect(output).toContain('2024: 20000');
      expect(output).toContain('2023: 18000');
    });

    it('renders year-keyed groups in chronological order, not count order', () => {
      const output = text(sampleResult);
      const positions = ['2022', '2023', '2024'].map((year) => output.indexOf(`${year}:`));
      expect(positions[0]).toBeLessThan(positions[1]!);
      expect(positions[1]!).toBeLessThan(positions[2]!);
    });

    it('keeps count-desc order for non-time-series groupings', () => {
      const output = text({
        meta: {
          count: 100,
          groups_count: 2,
          next_cursor: null,
        },
        groups: [
          { key: 'article', key_display_name: 'article', count: 80 },
          { key: 'book', key_display_name: 'book', count: 20 },
        ],
      });
      expect(output.indexOf('article: 80')).toBeLessThan(output.indexOf('book: 20'));
    });

    it('renders every group returned on the page', () => {
      const groups = Array.from({ length: 60 }, (_, index) => ({
        key: `group-${index + 1}`,
        key_display_name: `Group ${index + 1}`,
        count: 60 - index,
      }));
      const output = text({
        meta: {
          count: 600,
          groups_count: groups.length,
          next_cursor: null,
        },
        groups,
      });

      expect(output).toContain('Group 1 (group-1): 60');
      expect(output).toContain('Group 60 (group-60): 1');
    });

    it('returns "No groups" for empty results', () => {
      const output = text({
        meta: {
          count: 0,
          groups_count: 0,
          next_cursor: null,
        },
        groups: [],
      });
      expect(output).toContain('No groups found');
      expect(output).toContain('count=0');
      expect(output).toContain('groups_count=0');
    });

    it('surfaces next_cursor when present', () => {
      const output = text({
        meta: {
          count: 500,
          groups_count: 200,
          next_cursor: 'nxt-abc',
        },
        groups: [{ key: 'k', key_display_name: 'K', count: 1 }],
      });
      expect(output).toContain('nxt-abc');
      expect(output).toContain('200 groups on this page');
    });

    it('escapes provider labels at the line start so none becomes a Markdown block (gh #76)', () => {
      const labels = [
        '# Journal &constructor; *Ann* <genus>',
        '- Listy Source',
        '+ Plus Source',
        '1. Ordered Source',
        '2) Paren Source',
        '[ref]: http://x.test',
        '> Quoted Source',
        'Fish <Actinopterygii>',
        '[Ir(tpy)(ppy)H](+) `code` 5~10 ~~x~~ _e_ a\\*b',
        '    indented',
      ];
      const groups = labels.map((label, index) => ({
        key: `https://openalex.org/S${index}`,
        key_display_name: label,
        count: 10 - index,
      }));
      const output = text({
        meta: { count: 100, groups_count: groups.length, next_cursor: null },
        groups,
      });

      // Two paragraphs of text; the only links are the GFM autolinks of the URL keys.
      expect(nodeTypes(output).filter((t) => !['text', 'link'].includes(t))).toEqual([
        'paragraph',
        'paragraph',
      ]);
      const rendered = renderedText(output);
      for (const [index, label] of labels.entries()) {
        expect(rendered).toContain(
          `${label.trimStart()} (https://openalex.org/S${index}): ${10 - index}`,
        );
      }
    });

    it('renders a URL group key byte-identical', () => {
      const output = text({
        meta: { count: 3, groups_count: 1, next_cursor: null },
        groups: [
          {
            key: 'https://openalex.org/subfields/some_field_',
            key_display_name: 'Some Field',
            count: 3,
          },
        ],
      });
      expect(output).toContain('Some Field (https://openalex.org/subfields/some_field_): 3');
    });

    it('reads a multi-line group label, key, and unknown-bucket label back intact (gh #128)', async () => {
      const groups = [
        {
          key: 'https://openalex.org/I1',
          key_display_name: 'Line one\n- not a list\n    indented ',
          count: 30,
        },
        { key: 'raw key\r\n# not a heading', key_display_name: null, count: 20 },
        {
          key: 'Wichmann, Arthur,\n    b. 1851.',
          key_display_name: 'Wichmann, Arthur,\n    b. 1851.',
          count: 15,
        },
        { key: 'unknown', key_display_name: 'no\n> quote', count: 5, is_unknown: true as const },
      ];
      mockAnalyze.mockResolvedValue({
        meta: { count: 70, groups_count: 4, next_cursor: null },
        groups,
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'authorships.institutions.id',
        include_unknown: true,
      });

      expect(result.isError).toBeFalsy();
      const output = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      const blocks = ['list', 'heading', 'blockquote', 'table', 'code', 'thematicBreak'];
      expect(nodeTypes(output).filter((t) => blocks.includes(t))).toEqual([]);
      const rendered = renderedText(output);
      expect(rendered).toContain(
        'Line one\n- not a list\n    indented  (https://openalex.org/I1): 30',
      );
      expect(rendered).toContain('raw key\n# not a heading: 20');
      expect(rendered).toContain('Wichmann, Arthur,\n    b. 1851.: 15');
      expect(rendered).toContain('unknown (no value; key unknown, label no\n> quote): 5');
    });

    /**
     * A nested group's label and key can span lines and open with block syntax; each must stay
     * inside its own bullet at its own depth, so the tree a client renders matches the groups.
     * (gh #150)
     */
    it('keeps multi-line and block-shaped labels inside their own bullet at every depth', () => {
      const output = text({
        meta: { count: 70, groups_count: 2, next_cursor: null },
        groups: [
          {
            key: 'https://openalex.org/I1',
            key_display_name: '# Inst\n- not a list\n    indented ',
            count: 50,
            groups: [
              {
                key: 'raw key\r\n> not a quote',
                key_display_name: null,
                count: 30,
                groups: [
                  { key: '1. one', key_display_name: '1. one', count: 20 },
                  { key: 'unknown', key_display_name: 'no\n## h', count: 5, is_unknown: true },
                ],
              },
              { key: 'k', key_display_name: '- dash\n\nblank line', count: 20, groups: [] },
            ],
          },
          { key: 'https://openalex.org/I2', key_display_name: 'Plain', count: 20, groups: [] },
        ],
      });

      const blocks = ['heading', 'blockquote', 'table', 'code', 'thematicBreak'];
      expect(nodeTypes(output).filter((t) => blocks.includes(t))).toEqual([]);
      expect(nodeTypes(output).filter((t) => t === 'listItem')).toHaveLength(6);
      expect(bulletTree(output)).toEqual([
        {
          text: '# Inst\n- not a list\n    indented  (https://openalex.org/I1): 50',
          children: [
            {
              text: 'raw key\n> not a quote: 30',
              children: [
                { text: '1. one: 20', children: [] },
                { text: 'unknown (no value; key unknown, label no\n## h): 5', children: [] },
              ],
            },
            { text: '- dash\n\nblank line (k): 20', children: [] },
          ],
        },
        { text: 'Plain (https://openalex.org/I2): 20', children: [] },
      ]);
    });

    it('renders nested years ascending with the unknown bucket last, upstream order kept', () => {
      const years = [
        { key: '2024', key_display_name: '2024', count: 300 },
        { key: '-111', key_display_name: '-111', count: 85, is_unknown: true as const },
        { key: '2022', key_display_name: '2022', count: 200 },
        { key: '2023', key_display_name: '2023', count: 250 },
      ];
      const output = text({
        meta: { count: 835, groups_count: 1, next_cursor: null },
        groups: [
          {
            key: 'https://openalex.org/types/article',
            key_display_name: 'article',
            count: 835,
            groups: years,
          },
        ],
      });
      expect(bulletTree(output)[0]?.children.map((c) => c.text)).toEqual([
        '2022: 200',
        '2023: 250',
        '2024: 300',
        'unknown (no value; key -111): 85',
      ]);
    });
  });

  /**
   * OpenAlex counts a filter naming a merged-away ID as the surviving entity and names each such
   * ID in `meta.merged_ids`, on single-field and nested pages alike. The tool carries the pairs on
   * both surfaces with no notice, and a page without them unchanged. (gh #155)
   */
  describe('merged IDs (gh #155)', () => {
    afterEach(() => vi.unstubAllGlobals());

    const PAIR = {
      id: 'https://openalex.org/A5107411446',
      merge_into_id: 'https://openalex.org/A5107863564',
    };
    const MERGED_LINE =
      '**Merged IDs:** https://openalex.org/A5107411446 merged into https://openalex.org/A5107863564';
    const INPUT = {
      entity_type: 'works' as const,
      group_by: 'publication_year',
      filters: { 'authorships.author.id': 'A5107411446' },
    };
    const ECHO =
      'entity_type=works | group_by="publication_year" | filters={"authorships.author.id":"A5107411446"}';
    const years = [
      { key: '2021', key_display_name: '2021', count: 40 },
      { key: '2020', key_display_name: '2020', count: 35 },
    ];

    it.each([
      [
        'a page of groups',
        years,
        2,
        '75 total entities across 2 groups on this page:\n\n2020: 35\n2021: 40',
      ],
      ['an empty page', [], 0, 'No groups found. (count=75, groups_count=0)'],
    ])(
      'keeps %s without merged IDs byte-identical on both surfaces',
      async (_label, groups, expectedGroupsCount, body) => {
        mockAnalyze.mockResolvedValue({
          meta: { count: 75, groups_count: 2, next_cursor: null },
          groups,
        });
        const result = await runToolContract(analyzeTrendsTool, INPUT);
        expect(result.isError).toBeFalsy();
        const { notice, ...structured } = result.structuredContent as Record<string, unknown>;
        expect(structured).toEqual({
          meta: { count: 75, groups_count: expectedGroupsCount, next_cursor: null },
          groups,
          echo: ECHO,
          totalCount: 75,
        });
        // The framework appends the trailer as its own block, opening with a blank line.
        const trailer = `\n\n**Query:** \`${ECHO}\`\n**Entity Total:** 75`;
        expect(textOf(result)).toBe(
          notice === undefined ? `${body}\n${trailer}` : `${body}\n${trailer}\n> ${String(notice)}`,
        );
      },
    );

    it('carries merged_ids on both surfaces after the groups, with no notice', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 75, groups_count: 2, next_cursor: null, merged_ids: [PAIR] },
        groups: years,
      });
      const result = await runToolContract(analyzeTrendsTool, INPUT);
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.meta).toEqual({
        count: 75,
        groups_count: 2,
        next_cursor: null,
        merged_ids: [PAIR],
      });
      expect(structured).not.toHaveProperty('notice');
      expect(textOf(result)).toContain(
        `75 total entities across 2 groups on this page:\n\n2020: 35\n2021: 40\n\n${MERGED_LINE}\n\n\n**Query:**`,
      );
    });

    it('renders merged_ids after a nested page’s bullets, outside the last bullet', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 75, groups_count: 1, next_cursor: 'IjE5OTYi', merged_ids: [PAIR] },
        groups: [
          {
            key: '2021',
            key_display_name: '2021',
            count: 40,
            groups: [{ key: 'article', key_display_name: 'article', count: 40 }],
          },
        ],
      });
      const result = await runToolContract(analyzeTrendsTool, {
        ...INPUT,
        group_by: 'publication_year,type',
      });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { meta: unknown }).meta).toMatchObject({
        merged_ids: [PAIR],
      });
      const [body = ''] = textOf(result).split('\n\n**Query:**');
      expect(body).toContain(
        `- 2021: 40\n  - article: 40\n\n${MERGED_LINE}\n\nUpstream next_cursor:`,
      );
      expect(bulletTree(body)).toEqual([
        { text: '2021: 40', children: [{ text: 'article: 40', children: [] }] },
      ]);
    });

    it('carries merged_ids on an empty page', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 0, groups_count: 0, next_cursor: null, merged_ids: [PAIR] },
        groups: [],
      });
      const result = await runToolContract(analyzeTrendsTool, INPUT);
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { meta: unknown }).meta).toMatchObject({
        merged_ids: [PAIR],
      });
      expect(textOf(result)).toContain(
        `No groups found. (count=0, groups_count=0)\n\n${MERGED_LINE}\n\n\n**Query:**`,
      );
    });

    it('carries the pair a merged author filter draws through the real service', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                meta: { count: 75, groups_count: 2, merged_ids: [PAIR], cost_usd: 0.0001 },
                group_by: years,
              }),
              { status: 200 },
            ),
          ),
        ),
      );
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockAnalyze.mockImplementation((...args: unknown[]) =>
        service.analyze(...(args as Parameters<typeof service.analyze>)),
      );

      const result = await runToolContract(analyzeTrendsTool, INPUT);
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { meta: unknown }).meta).toEqual({
        count: 75,
        groups_count: 2,
        next_cursor: null,
        merged_ids: [PAIR],
      });
      expect(textOf(result)).toContain(MERGED_LINE);
    });
  });

  /**
   * OpenAlex stops a slow `group_by` after 5 seconds and answers with the groups it had counted by
   * then, so a page can lack groups of any size and rank: every notice, and the heading, that reads
   * it as complete gives way to one notice saying it is partial. Notices about the request stay,
   * and a complete page is unchanged. (gh #186)
   */
  describe('timed-out aggregations (gh #186)', () => {
    const PARTIAL =
      'OpenAlex stopped this query after 5 seconds, so the count, the groups, and every statistic are partial: groups can be missing, and the figures and order of those shown can differ on the next call. A null `next_cursor` or a short page does not mean that every group was returned. To let OpenAlex finish, narrow the request with `filters`.';
    const LINE =
      '**Timed out:** true — OpenAlex stopped this query after 5 seconds, so this answer is partial.';
    type Group = AnalyzeResult['groups'][number];
    const group = (key: string, count: number, extra: Partial<Group> = {}): Group => ({
      key,
      key_display_name: key,
      count,
      ...extra,
    });
    const ranked = (key: string, name: string, value: number | null): Group =>
      group(key, 5, { metric: { name, value } });
    const years = [group('2021', 40), group('2020', 35)];

    async function analyze(
      timedOut: boolean,
      args: Record<string, unknown>,
      groups: Group[],
      next_cursor: string | null = null,
    ) {
      mockAnalyze.mockResolvedValue({
        meta: {
          count: 75,
          groups_count: groups.length,
          next_cursor,
          ...(timedOut && { timed_out: true }),
        },
        groups,
      });
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_year',
        ...args,
      } as never);
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        meta: Record<string, unknown>;
        notice?: string;
      };
      const [body = ''] = textOf(result).split('\n\n**Query:**');
      return { meta: structured.meta, notice: structured.notice ?? '', body, text: textOf(result) };
    }

    const FWCI_MEAN = { rank_by: { field: 'fwci', stat: 'mean' } };
    const FWCI_MAX = { rank_by: { field: 'fwci', stat: 'max' } };

    /** [what the notice reads into the page, input, groups, a sentence of the complete notice] */
    it.each<[string, Record<string, unknown>, Group[], string]>([
      ['no groups on a first call', {}, [], 'No groups returned for'],
      ['no groups under a cursor that opens a walk', { cursor: '*' }, [], 'No groups returned for'],
      ['the end of a walk', { cursor: 'c9' }, [], 'Pagination exhausted for'],
      [
        'the stop conditions of a key-ordered walk',
        { order: 'key', per_page: 2 },
        years,
        "Showing 2 groups in key-ascending order. OpenAlex can wrap a key-ordered walk to earlier groups. Stop when a page's first key repeats an earlier key, or when a page is short or empty.",
      ],
      [
        'the one page of a key-ordered cross-tab',
        { group_by: 'publication_year,type', order: 'key', per_page: 2 },
        years.map((year) => ({ ...year, groups: [group('article', 9)] })),
        'no further page exists, and groups past per_page (2) at any level are not returned.',
      ],
      [
        'the largest count an omitted group can have',
        { per_page: 2 },
        years,
        'Smallest shown has count = 35; any omitted group has count ≤ 35.',
      ],
      [
        'the largest count an omitted top-level group can have',
        { group_by: 'publication_year,type', per_page: 2 },
        years.map((year) => ({ ...year, groups: [group('article', 9), group('review', 1)] })),
        'any omitted top-level group has count ≤ 35. Each nested level is also capped at per_page (2) by count',
      ],
      [
        'a full nested level under a short top level',
        { group_by: 'publication_year,type', per_page: 2 },
        [group('2021', 40, { groups: [group('article', 9), group('review', 1)] })],
        'so a nested list of 2 groups may omit smaller ones.',
      ],
      [
        'the largest value an omitted ranked group can have',
        { ...FWCI_MEAN, per_page: 2 },
        [ranked('2021', 'mean_fwci', 9), ranked('2020', 'mean_fwci', 8)],
        'Lowest shown has mean_fwci = 8; any omitted group has mean_fwci ≤ 8.',
      ],
      [
        'a ranking whose omitted groups have no value',
        { ...FWCI_MAX, per_page: 2 },
        [ranked('2021', 'max_fwci', 9), ranked('2020', 'max_fwci', null)],
        'so the omitted groups have no value either.',
      ],
      [
        'a field no group has a value of',
        { ...FWCI_MAX, per_page: 5 },
        [ranked('2021', 'max_fwci', null), ranked('2020', 'max_fwci', null)],
        'A ranking alone gets no mean, min, or max of some fields',
      ],
      [
        'a full page of groups without a value',
        { ...FWCI_MEAN, per_page: 2 },
        [ranked('2021', 'mean_fwci', null), ranked('2020', 'mean_fwci', null)],
        'so groups that have one may follow past per_page (2).',
      ],
      [
        'groups without a value at the head of a ranking',
        { ...FWCI_MEAN, per_page: 5 },
        [ranked('2021', 'mean_fwci', null), ranked('2020', 'mean_fwci', 8)],
        'The first 1 groups have a null mean_fwci',
      ],
      [
        'a tie',
        { ...FWCI_MEAN, per_page: 5 },
        [ranked('2021', 'mean_fwci', 3), ranked('2020', 'mean_fwci', 3)],
        'Every group on this page has mean_fwci = 3, so they tie',
      ],
      [
        'a nested list no group of which has a value',
        { group_by: 'publication_year,type', ...FWCI_MEAN, per_page: 5 },
        [
          { ...ranked('2021', 'mean_fwci', 9), groups: [ranked('article', 'mean_fwci', null)] },
          { ...ranked('2020', 'mean_fwci', 8), groups: [ranked('article', 'mean_fwci', 8)] },
        ],
        '1 nested list holds only groups with a null mean_fwci',
      ],
      [
        'a ranking that came back with no statistic',
        { group_by: 'version', ...FWCI_MEAN },
        [group('publishedVersion', 9), group('acceptedVersion', 2)],
        'OpenAlex returned no mean_fwci for this group_by, so the groups are not ranked by it',
      ],
      [
        'every group of a true/false field',
        { group_by: 'is_oa', per_page: 1 },
        [group('true', 40), group('false', 35)],
        'returned all 2 groups, with none omitted.',
      ],
    ])('replaces %s', async (_label, args, groups, complete) => {
      const whole = await analyze(false, args, groups);
      expect(whole.notice).toContain(complete);
      expect(whole.meta).not.toHaveProperty('timed_out');
      expect(whole.text).not.toContain('Timed out');

      const partial = await analyze(true, args, groups);
      expect(partial.notice).toBe(PARTIAL);
      expect(partial.meta.timed_out).toBe(true);
      expect(partial.body.startsWith(`${LINE}\n\n`)).toBe(true);
      expect(quotedNotice(partial.text).quoted).toBe(PARTIAL);
    });

    it('keeps only the fact of a cursor that was not sent', async () => {
      const args = { group_by: 'authorships.institutions.continent', cursor: 'c2' };
      const groups = [group('Q46', 40), group('Q48', 35)];
      expect((await analyze(false, args, groups)).notice).toBe(
        '`cursor` was not applied: OpenAlex returns every group of this group_by on one page, in count order, so there is no further page.',
      );
      expect((await analyze(true, args, groups)).notice).toBe(
        `\`cursor\` was not applied: OpenAlex does not page this group_by by cursor. ${PARTIAL}`,
      );
    });

    it('keeps the notices about the request and the countries cap', async () => {
      const { notice } = await analyze(
        true,
        { group_by: 'authorships.countries', filters: { is_oa: true }, per_page: 500 },
        [group('US', 40)],
      );
      const kept = [
        'per_page 500 exceeds the maximum of 200; using per_page 200.',
        'is_oa',
        PARTIAL,
        'only the first 100 authorships of each work',
      ].map((sentence) => notice.indexOf(sentence));
      expect(kept).not.toContain(-1);
      expect(kept).toEqual(kept.toSorted((a, b) => a - b));
    });

    it('names the full-text filter the caller sent, and never offers to split group counts', async () => {
      const { notice } = await analyze(
        true,
        { filters: { 'fulltext.search.exact': '"publ* hous*" OR "soci* hous*"' } },
        years,
      );
      expect(notice).toContain(
        'To let OpenAlex finish, use fewer wildcards, or search titles and abstracts only, with a `title_and_abstract.search.exact` filter in place of `fulltext.search.exact`; a heavy search can need both.',
      );
      expect(notice).not.toContain('split');
    });

    describe('text', () => {
      it('counts the entities without calling them the total', async () => {
        expect((await analyze(false, {}, years)).body).toBe(
          '75 total entities across 2 groups on this page:\n\n2020: 35\n2021: 40\n',
        );
        expect((await analyze(true, {}, years)).body).toBe(
          `${LINE}\n\n75 entities across 2 groups on this page:\n\n2020: 35\n2021: 40\n`,
        );
      });

      it.each<[string, Group[], string]>([
        [
          'ranked',
          [ranked('2021', 'mean_fwci', 9), ranked('2020', 'mean_fwci', 8)],
          ', ranked by mean_fwci, descending',
        ],
        [
          'not ranked for want of a value',
          [ranked('2021', 'mean_fwci', null)],
          ', not ranked (no group has a mean_fwci value)',
        ],
        [
          'not ranked for a tie',
          [ranked('2021', 'mean_fwci', 3), ranked('2020', 'mean_fwci', 3)],
          ', not ranked (every group has mean_fwci 3)',
        ],
      ])('does not call a page %s', async (_label, groups, clause) => {
        const heading = `entities across ${groups.length} groups on this page`;
        expect((await analyze(false, FWCI_MEAN, groups)).body).toContain(`${heading}${clause}:`);
        const { body } = await analyze(true, FWCI_MEAN, groups);
        expect(body).toContain(`75 ${heading}:`);
        expect(body).not.toContain('ranked');
        // The statistic each group carries stays: it is what OpenAlex computed so far.
        expect(body).toContain('· mean_fwci');
      });

      it('returns next_cursor as OpenAlex sent it, with no advice to stop on a short page', async () => {
        const args = { order: 'key', per_page: 5 };
        const whole = await analyze(false, args, years, 'IjE4NzUi');
        expect(whole.body).toContain('Upstream next_cursor: `IjE4NzUi`. OpenAlex can wrap');
        const partial = await analyze(true, args, years, 'IjE4NzUi');
        expect(partial.meta.next_cursor).toBe('IjE4NzUi');
        expect(partial.body.trimEnd().endsWith('Upstream next_cursor: `IjE4NzUi`.')).toBe(true);
      });

      it('does not say that an empty page found no groups', async () => {
        expect((await analyze(false, {}, [])).body).toBe(
          'No groups found. (count=75, groups_count=0)\n',
        );
        expect((await analyze(true, {}, [])).body).toBe(
          `${LINE}\n\nNo groups found by then. (count=75, groups_count=0)\n`,
        );
      });
    });
  });

  /**
   * A notice is authored Markdown: the framework quotes it into `content[]` and escapes nothing,
   * so the echo it repeats is escaped in the handler. Both surfaces carry the same string, and
   * the caller's text reads back as sent; the `echo` field itself stays raw. (gh #127)
   */
  describe('caller text in notices (gh #127)', () => {
    const hostile = {
      group_by: 'type <i>x</i> *y*',
      filters: {
        'display_name.search': 'zqxjkvwq [x](https://evil.test) _emph_ <b>tag</b>',
        doi: 'https://doi.org/10.1002/a_b*c~d',
      },
    };
    const echo =
      'entity_type=works | group_by="type <i>x</i> *y*" | filters={"display_name.search":"zqxjkvwq [x](https://evil.test) _emph_ <b>tag</b>","doi":"https://doi.org/10.1002/a_b*c~d"}';

    it.each([
      [
        'an empty first page',
        {},
        `No groups returned for ${echo}. Try removing filters or grouping by a different field.`,
      ],
      [
        'an exhausted cursor page',
        { cursor: 'next-page' },
        `Pagination exhausted for ${echo} | order=key — the previous page held the last group, so this one came back empty. Stop paging rather than removing filters or regrouping. OpenAlex can wrap a key-ordered walk to earlier groups. Stop when a page's first key repeats an earlier key, or when a page is short or empty.`,
      ],
    ] as const)('reads the echo back as sent on %s', async (_label, extra, expected) => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 0, groups_count: 0, next_cursor: null },
        groups: [],
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        ...hostile,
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
      expect(renderedText(markdown)).toBe(expected);
      // The echo field is data, raw on both surfaces: a code span in the trailer.
      expect(structured.echo.startsWith(echo)).toBe(true);
      expect(renderedText(text)).toContain(`Query: ${structured.echo}`);
    });
  });

  describe('unknown bucket (gh #75)', () => {
    const text = (result: AnalyzeResult) => {
      const blocks = analyzeTrendsTool.format?.(result) ?? [];
      return (blocks[0] as { type: 'text'; text: string }).text;
    };

    it('carries is_unknown through structuredContent and labels the bucket as unknown', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 54351, groups_count: 2, next_cursor: null },
        groups: [
          { key: '-111.0', key_display_name: '-111.0', count: 48777, is_unknown: true },
          { key: '0.0', key_display_name: '0.0', count: 171 },
        ],
      });
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'apc_paid.value_usd',
        include_unknown: true,
      });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as AnalyzeResult).groups).toEqual([
        { key: '-111.0', key_display_name: '-111.0', count: 48777, is_unknown: true },
        { key: '0.0', key_display_name: '0.0', count: 171 },
      ]);
      const content = (result.content[0] as { text: string }).text;
      expect(content).toContain('unknown (no value; key -111.0): 48777');
      expect(content).not.toMatch(/^-111\.0: 48777$/m);
      expect(content).toContain('0.0: 171');
    });

    it.each([
      ['-111', '-111', 'unknown (no value; key -111): 85'],
      ['unknown', 'unknown', 'unknown (no value; key unknown): 85'],
      [
        'https://openalex.org/subfields/unknown',
        'unknown',
        'unknown (no value; key https://openalex.org/subfields/unknown): 85',
      ],
      [
        'https://openalex.org/countries/UNKNOWN',
        'unknown',
        'unknown (no value; key https://openalex.org/countries/UNKNOWN): 85',
      ],
      ['unknown', 'Not recorded', 'unknown (no value; key unknown, label Not recorded): 85'],
    ])('labels the %s bucket (display %s) as unknown', (key, display, line) => {
      const output = text({
        meta: { count: 100, groups_count: 1, next_cursor: null },
        groups: [{ key, key_display_name: display, count: 85, is_unknown: true }],
      });
      expect(output).toContain(line);
    });

    it('renders a year trend ascending with the unknown bucket last, upstream order kept', async () => {
      const groups = [
        { key: '2024', key_display_name: '2024', count: 300 },
        { key: '-111', key_display_name: '-111', count: 85, is_unknown: true as const },
        { key: '2022', key_display_name: '2022', count: 200 },
        { key: '2023', key_display_name: '2023', count: 250 },
      ];
      mockAnalyze.mockResolvedValue({
        meta: { count: 835, groups_count: 4, next_cursor: null },
        groups,
      });
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_year',
        include_unknown: true,
      });

      expect((result.structuredContent as AnalyzeResult).groups.map((g) => g.key)).toEqual([
        '2024',
        '-111',
        '2022',
        '2023',
      ]);
      const content = (result.content[0] as { text: string }).text;
      const order = ['2022: 200', '2023: 250', '2024: 300', 'unknown (no value; key -111): 85'].map(
        (line) => content.indexOf(line),
      );
      expect(order.every((position) => position >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    it('labels the unknown bucket on a full key-order page that continues by cursor', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 54351, groups_count: 2, next_cursor: 'next-page' },
        groups: [
          { key: '0.0', key_display_name: '0.0', count: 62 },
          { key: 'unknown', key_display_name: 'unknown', count: 48777, is_unknown: true },
        ],
      });
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'apc_paid.value_usd',
        include_unknown: true,
        order: 'key',
        per_page: 2,
      });
      const content = result.content.map((b) => (b as { text: string }).text).join('\n');
      expect(content).toContain('0.0: 62\nunknown (no value; key unknown): 48777');
      expect((result.structuredContent as { notice?: string }).notice).toContain('next_cursor');
    });

    it('reports an exhausted continuation the same way with include_unknown set', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 54351, groups_count: 0, next_cursor: null },
        groups: [],
      });
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'apc_paid.value_usd',
        include_unknown: true,
        order: 'key',
        cursor: 'past-the-end',
      });
      expect(result.isError).toBeFalsy();
      expect((result.content[0] as { text: string }).text).toContain('No groups found');
      expect((result.structuredContent as { notice?: string }).notice).toContain(
        'Pagination exhausted',
      );
    });

    it('rejects a non-boolean include_unknown before the round trip', async () => {
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'apc_paid.value_usd',
        include_unknown: 'yes' as unknown as boolean,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(mockAnalyze).not.toHaveBeenCalled();
    });

    it('documents keying, the boolean case, and that the key is not a filter value', () => {
      const description = analyzeTrendsTool.input.shape.include_unknown.description ?? '';
      expect(description).toContain('is_unknown');
      expect(description).toContain('-111');
      expect(description).toContain('/unknown');
      expect(description).toMatch(/boolean/i);
      expect(description).toMatch(/not a filter value/i);
    });

    it('names the bare unknown key and the upper-case /UNKNOWN country key (gh #157)', () => {
      const input = analyzeTrendsTool.input.shape.include_unknown.description ?? '';
      const output =
        analyzeTrendsTool.output.shape.groups.element.shape.is_unknown.description ?? '';
      for (const description of [input, output]) {
        expect(description).toContain('"unknown"');
        expect(description).toContain('/countries/UNKNOWN');
        expect(description).toContain('/unknown');
      }
    });
  });

  /**
   * OpenAlex builds `authorships.countries` groups from each work's first 100 authorships, so a
   * country distribution over large collaborations undercounts; `authorships.institutions.country_code`
   * and every other `authorships.*` group_by count all authorships. The response carried the
   * capped counts with nothing saying so. (gh #91)
   */
  describe('authorships.countries first-100 cap (gh #91)', () => {
    const CAP = /first 100 authorships/;
    const FULL_COUNT_FIELD = 'authorships.institutions.country_code';
    const contentText = (blocks: { type: string; text?: string }[] | undefined) =>
      (blocks ?? []).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');
    const noticeOf = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { notice?: string } | undefined)?.notice;

    const countryGroups: AnalyzeResult = {
      meta: { count: 1, groups_count: 2, next_cursor: null },
      groups: [
        { key: 'https://openalex.org/countries/US', key_display_name: 'United States', count: 1 },
        { key: 'https://openalex.org/countries/DE', key_display_name: 'Germany', count: 1 },
      ],
    };

    it.each<[groupBy: string, extra: Record<string, unknown>]>([
      ['authorships.countries', {}],
      ['authorships.countries', { include_unknown: true }],
      ['authorships.countries:include_unknown', {}],
      ['authorships.countries:known', {}],
    ])(
      'discloses the cap and the full-count field on both surfaces for works grouped by %s %o, from one service call',
      async (groupBy, extra) => {
        mockAnalyze.mockResolvedValue(countryGroups);

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: groupBy,
          filters: { openalex: 'W1858542512' },
          ...extra,
        });

        expect(result.isError).toBeFalsy();
        expect(mockAnalyze).toHaveBeenCalledTimes(1);
        for (const surface of [noticeOf(result) ?? '', contentText(result.content)]) {
          expect(surface).toMatch(CAP);
          expect(surface).toContain(FULL_COUNT_FIELD);
          expect(surface).not.toContain('authors_count:>100');
        }
        expect((result.structuredContent as AnalyzeResult).groups).toEqual(countryGroups.groups);
      },
    );

    it.each<[label: string, page: AnalyzeResult, extra: Record<string, unknown>, other: string]>([
      [
        'a full page (cap reached)',
        { ...countryGroups, meta: { ...countryGroups.meta, groups_count: 2 } },
        { per_page: 2 },
        'top 2 groups by count',
      ],
      [
        'an empty first page',
        { meta: { count: 0, groups_count: 0, next_cursor: null }, groups: [] },
        {},
        'No groups returned',
      ],
      [
        'a cursor continuation past the last group',
        { meta: { count: 1, groups_count: 0, next_cursor: null }, groups: [] },
        { order: 'key', cursor: 'past-the-end' },
        'Pagination exhausted',
      ],
    ])('keeps the other notice beside the cap on %s', async (_label, page, extra, other) => {
      mockAnalyze.mockResolvedValue(page);

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'authorships.countries',
        ...extra,
      });

      const notice = noticeOf(result) ?? '';
      expect(notice).toContain(other);
      expect(notice).toMatch(CAP);
      const text = contentText(result.content);
      expect(text).toContain(other);
      expect(text).toMatch(CAP);
      expect(mockAnalyze).toHaveBeenCalledTimes(1);
    });

    it.each([
      // Measured to count every authorship of a 2,932-author work, not its first 100.
      ['works', 'authorships.institutions.country_code'],
      ['works', 'authorships.institutions.type'],
      ['works', 'authorships.institutions.id'],
      ['works', 'authorships.institutions.ror'],
      ['works', 'authorships.institutions.lineage'],
      ['works', 'authorships.affiliations.institution_ids'],
      ['works', 'authorships.author.id'],
      ['works', 'authorships.author.orcid'],
      ['works', 'publication_year'],
      ['works', 'authors_count'],
      ['authors', 'last_known_institutions.country_code'],
      ['sources', 'authorships.countries'],
    ] as const)('adds no cap notice for %s grouped by %s', async (entityType, groupBy) => {
      mockAnalyze.mockResolvedValue(countryGroups);

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: entityType,
        group_by: groupBy,
        filters: { openalex: 'W1858542512' },
      });

      expect(noticeOf(result)).toBeUndefined();
      expect(contentText(result.content)).not.toMatch(CAP);
    });

    it('states the cap on authorships.countries alone in the group_by and notice descriptions', () => {
      const groupBy = analyzeTrendsTool.input.shape.group_by.description ?? '';
      expect(groupBy).toMatch(/authorships\.countries[^.]*first 100 authorships/);
      expect(groupBy).toMatch(/authorships\.institutions\.country_code[^.]*every authorship/);
      const notice = analyzeTrendsTool.enrichment?.notice.description ?? '';
      expect(notice).toMatch(/authorships\.countries[^.]*first 100 authorships/);
      for (const description of [groupBy, notice]) {
        expect(description).not.toContain('authorships.*');
        expect(description).not.toContain('authors_count:>100');
      }
    });
  });

  describe('aggregation contracts through the real service', () => {
    const fetchMock = vi.fn<typeof fetch>();

    beforeEach(async () => {
      fetchMock.mockReset();
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockAnalyze.mockImplementation((...args: unknown[]) =>
        service.analyze(...(args as Parameters<typeof service.analyze>)),
      );
    });

    afterEach(() => vi.unstubAllGlobals());

    function reply(groups: unknown[], count: number, nextCursor: string | null = null) {
      fetchMock.mockImplementationOnce(async () =>
        Response.json({
          meta: { count, groups_count: groups.length, next_cursor: nextCursor },
          group_by: groups,
        }),
      );
    }

    it.each(['count', undefined] as const)(
      'uses effective key order with a cursor and order %s (gh #41)',
      async (order) => {
        reply(
          [
            { key: '1007', key_display_name: '1007', count: 1 },
            { key: '1019', key_display_name: '1019', count: 1 },
            { key: '1400', key_display_name: '1400', count: 2188 },
          ],
          328395448,
          'IjE0MDAi',
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year',
          per_page: 3,
          order,
          cursor: '*',
        });
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('cursor')).toBe('*');
        const structured = result.structuredContent as AnalyzeResult & {
          echo: string;
          notice: string;
        };
        expect(structured.meta.next_cursor).toBe('IjE0MDAi');
        expect(structured.groups.map((g) => g.key)).toEqual(['1007', '1019', '1400']);
        expect(structured.echo).toContain('order=key');
        for (const surface of [structured.notice, textOf(result)]) {
          expect(surface).toContain('key-ascending order');
          expect(surface).not.toContain('top 3 groups by count');
          expect(surface).not.toContain('omitted group has count');
        }
      },
    );

    it.each(['has_doi', 'has_doi:include_unknown'])(
      'reports effective count order for boolean field %s (gh #41)',
      async (groupBy) => {
        const groups = [
          { key: 'true', key_display_name: 'true', count: 2 },
          { key: 'false', key_display_name: 'false', count: 1 },
        ];
        reply(groups, 3);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: groupBy,
          order: 'key',
          per_page: 2,
        });
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.has('cursor')).toBe(
          false,
        );
        expect(result.structuredContent).toMatchObject({
          groups,
          echo: expect.stringContaining('order=count'),
        });
        // Both groups a boolean field has are on the page, so none is omitted. (gh #164)
        expect(result.structuredContent).not.toHaveProperty('notice');
        expect(textOf(result)).toContain('true: 2\nfalse: 1');
        expect(textOf(result)).not.toContain('key-ascending');
        expect(textOf(result)).not.toContain('wrap');
        expect(textOf(result)).not.toContain('Showing the top');
      },
    );

    /**
     * OpenAlex returns every bucket of a continent field, works `version`, or works
     * `best_open_version` on one count-descending page, ignoring `per_page`, `sort`, and any
     * `cursor`. The service suite tables the fields; these read what the caller is told in each
     * state such a page comes back in. Fixtures are live responses (2026-12-14). (gh #164)
     */
    describe('fixed-bucket and boolean fields (gh #164)', () => {
      const bucket = (key: string, count: number, label = key) => ({
        key,
        key_display_name: label,
        count,
      });
      const VERSIONS = [
        bucket('publishedVersion', 187442024),
        bucket('submittedVersion', 72183716),
        bucket('acceptedVersion', 4866545),
      ];
      const VERSIONS_AND_UNKNOWN = [VERSIONS[0], bucket('unknown', 72317188), ...VERSIONS.slice(1)];
      const CONTINENTS = [
        bucket('Q48', 23986328, 'Asia'),
        bucket('Q46', 13609502, 'Europe'),
        bucket('Q49', 10266493, 'North America'),
        bucket('Q18', 4426038, 'South America'),
        bucket('Q15', 2137658, 'Africa'),
        bucket('Q55643', 805719, 'Oceania'),
        bucket('Q51', 5, 'Antarctica'),
      ];
      const OA = [bucket('false', 182223010), bucket('true', 117473792)];
      const MAG_ONLY = [
        bucket('false', 204940671),
        bucket('true', 72354492),
        bucket('unknown', 22401639),
      ];
      const NOT_APPLIED =
        '`cursor` was not applied: OpenAlex returns every group of this group_by on one page, in count order, so there is no further page.';
      const ignoredPerPage = (perPage: number, all: number) =>
        `OpenAlex ignored per_page (${perPage}) for this group_by and returned all ${all} groups, with none omitted.`;

      /** One call over `groups`: the request sent, and what each surface says. */
      async function analyze(args: Record<string, unknown>, groups: unknown[], count = 299696802) {
        reply(groups, count);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          ...args,
        } as never);
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as AnalyzeResult & {
          echo: string;
          notice?: string;
        };
        const text = textOf(result);
        expect(quotedNotice(text).quoted).toBe(structured.notice ?? '');
        return {
          sent: new URL(String(fetchMock.mock.lastCall?.[0])).searchParams,
          keys: structured.groups.map((g) => g.key),
          echo: structured.echo,
          notice: structured.notice,
          text,
        };
      }

      it.each([
        ['authors', 'last_known_institutions.continent', 3, CONTINENTS],
        ['works', 'version', 2, VERSIONS],
        ['works', 'version:include_unknown', 2, VERSIONS_AND_UNKNOWN],
      ] as const)(
        'keeps %s %s in count order under order "key", with no key-order claim',
        async (entity_type, group_by, per_page, groups) => {
          const { sent, keys, echo, notice, text } = await analyze(
            { entity_type, group_by, per_page, order: 'key' },
            [...groups],
          );
          expect(sent.has('cursor')).toBe(false);
          expect(keys).toEqual(groups.map((g) => g?.key));
          expect(echo).toContain('order=count');
          expect(echo).not.toContain('order=key');
          expect(notice).toBe(ignoredPerPage(per_page, groups.length));
          expect(text).not.toMatch(/key-ascending|wrap/);
        },
      );

      it.each([
        ['a cursor alone', {}, NOT_APPLIED],
        ['a cursor under order "key"', { order: 'key' }, NOT_APPLIED],
        [
          'a cursor and a per_page below the bucket count',
          { per_page: 1 },
          `${NOT_APPLIED} ${ignoredPerPage(1, 3)}`,
        ],
        ['a cursor and a per_page the buckets fill', { per_page: 3 }, NOT_APPLIED],
      ])('says a cursor was not applied for %s', async (_label, args, expected) => {
        const { sent, echo, notice, text } = await analyze(
          { group_by: 'version', cursor: 'abc', ...args },
          VERSIONS,
        );
        expect(sent.has('cursor')).toBe(false);
        expect(echo).not.toContain('order=key');
        expect(notice).toBe(expected);
        expect(text).not.toMatch(/key-ascending|wrap|exhausted/);
      });

      it('reads no groups beside an unsent cursor as no match, not a finished walk', async () => {
        const { notice } = await analyze(
          { group_by: 'institutions.continent', cursor: 'abc' },
          [],
          21,
        );
        expect(notice).toBe(
          `No groups returned for entity_type=works | group_by="institutions.continent". Try removing filters or grouping by a different field. ${NOT_APPLIED}`,
        );
      });

      it.each([
        ['works version at per_page 3', { group_by: 'version', per_page: 3 }, VERSIONS],
        ['works is_oa at per_page 2', { group_by: 'is_oa', per_page: 2 }, OA],
        [
          'works mag_only with its unknown group at per_page 3',
          { group_by: 'mag_only:include_unknown', per_page: 3 },
          MAG_ONLY,
        ],
      ])('claims no omitted group on a page %s fills', async (_label, args, groups) => {
        const { notice, text } = await analyze(args, groups);
        expect(notice).toBeUndefined();
        expect(text).not.toMatch(/Showing the top|omitted/);
      });

      it('names only the missing statistic on a ranked version page it fills', async () => {
        const { sent, notice } = await analyze(
          {
            group_by: 'version',
            per_page: 3,
            rank_by: { field: 'cited_by_count', stat: 'sum' },
          },
          VERSIONS,
        );
        expect(sent.get('sort')).toBe('cited_by_count.sum:desc');
        expect(notice).toBe(
          'OpenAlex returned no sum_cited_by_count for this group_by, so the groups are not ranked by it: they come back in count order, with no metric.',
        );
      });

      it('claims no lower-ranked group on a ranked is_oa page it fills', async () => {
        const { notice, text } = await analyze(
          { group_by: 'is_oa', per_page: 2, rank_by: { field: 'cited_by_count', stat: 'sum' } },
          [
            { ...OA[0], sum_cited_by_count: 1991193357.0 },
            { ...OA[1], sum_cited_by_count: 1361692177.0 },
          ],
        );
        expect(notice).toBeUndefined();
        expect(text).toContain('ranked by sum_cited_by_count, descending');
      });

      it('says no group has the statistic, not that one may follow, on a ranked is_oa page of nulls', async () => {
        const { notice } = await analyze(
          {
            group_by: 'is_oa',
            per_page: 2,
            rank_by: { field: 'apc_paid.value_usd', stat: 'mean' },
          },
          OA.map((g) => ({ ...g, mean_apc_paid_value_usd: null })),
        );
        expect(notice).toContain('A ranking alone gets no mean, min, or max of some fields');
        expect(notice).not.toContain('may follow');
      });

      it.each([
        [
          'type at per_page 3',
          { group_by: 'type', per_page: 3 },
          'Showing the top 3 groups by count. Smallest shown has count = 4866545; any omitted group has count ≤ 4866545. Narrow with `filters`, raise `per_page` (max 200), or enumerate all with `order: "key"`.',
        ],
        [
          'type ranked by a statistic no group carries',
          { group_by: 'type', per_page: 3, rank_by: { field: 'cited_by_count', stat: 'sum' } },
          'they come back in count order, with no metric. Pass the same field and stat in `measures` too to rank them by it. Showing the top 3 groups by count.',
        ],
        [
          'primary_location.version under order "key"',
          { group_by: 'primary_location.version', per_page: 3, order: 'key' },
          'Showing 3 groups in key-ascending order.',
        ],
      ])('keeps the notice a field that pages gets: %s', async (_label, args, expected) => {
        const { sent, notice } = await analyze(args, VERSIONS);
        expect(notice).toContain(expected);
        expect(sent.get('cursor')).toBe('order' in args ? '*' : null);
      });

      it('describes the fields that keep count order and drop a cursor', () => {
        const { order, cursor } = analyzeTrendsTool.input.shape;
        expect(order.description).toContain(
          'Fixed-bucket fields (continent fields, works version and best_open_version, and booleans) keep count order even with "key"',
        );
        expect(cursor.description).toContain(
          'A cursor on a continent field or works version or best_open_version is not sent, and `notice` says so',
        );
        expect(cursor.description).toContain(
          'A multi-field group_by takes no cursor, nor does a boolean field; OpenAlex refuses one.',
        );
        const notice = analyzeTrendsTool.enrichment?.notice.description ?? '';
        expect(notice).toContain('when a `cursor` was not applied');
        expect(notice).not.toContain('with the count-order truncation signal');
      });
    });

    it.each([
      ['works', 'has_abstract', { 'primary_topic.id': 'T10398' }],
      ['sources', 'is_in_doaj', undefined],
      ['awards', 'research_scope.is_research', { 'funder.id': 'F4320306076' }],
    ] as const)(
      'keeps count order for %s boolean %s under order "key", on both surfaces (gh #123)',
      async (entityType, groupBy, filters) => {
        const groups = [
          { key: 'true', key_display_name: 'true', count: 7 },
          { key: 'false', key_display_name: 'false', count: 3 },
        ];
        reply(groups, 10);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: entityType,
          group_by: groupBy,
          order: 'key',
          ...(filters ? { filters } : {}),
        });
        expect(result.isError).toBeFalsy();
        expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.has('cursor')).toBe(
          false,
        );
        const structured = result.structuredContent as AnalyzeResult & {
          echo: string;
          notice?: string;
        };
        expect(structured.groups).toEqual(groups);
        expect(structured.echo).toContain('order=count');
        expect(structured.echo).not.toContain('order=key');
        expect(structured.notice).toBeUndefined();
        expect(textOf(result)).toContain('true: 7\nfalse: 3');
        expect(textOf(result)).toContain('order=count');
        expect(textOf(result)).not.toContain('key-ascending');
      },
    );

    it('groups awards by start_year at /awards, years rendered in order on both surfaces (gh #125)', async () => {
      const groups = [
        { key: '2023', key_display_name: '2023', count: 412 },
        { key: '2021', key_display_name: '2021', count: 388 },
      ];
      reply(groups, 2904);
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'awards',
        group_by: 'start_year',
        filters: { 'funder.id': 'F4320306076', id: 'G417894356|G3618239412' },
      });
      expect(result.isError).toBeFalsy();
      const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
      expect(url.pathname).toBe('/awards');
      expect(url.searchParams.get('group_by')).toBe('start_year');
      expect(url.searchParams.get('filter')).toBe(
        'funder.id:F4320306076,id:https://openalex.org/G417894356|https://openalex.org/G3618239412',
      );
      expect(result.structuredContent).toMatchObject({
        meta: { count: 2904, groups_count: 2 },
        groups,
        echo: expect.stringContaining('entity_type=awards'),
        totalCount: 2904,
      });
      expect(textOf(result)).toContain('2904 total entities across 2 groups');
      expect(textOf(result)).toContain('2021: 388\n2023: 412');
    });

    it('names awards groupings and their amount_usd ranking in the group_by description (gh #125, #151)', () => {
      const description = analyzeTrendsTool.input.shape.group_by.description ?? '';
      expect(description).toContain('Awards: "start_year", "funder.id"');
      expect(description).toContain(
        'rank_by {"field": "amount_usd", "stat": "sum"} ranks them by summed amount_usd',
      );
      expect(description).not.toContain('do not sum amount_usd');
    });

    it.each([undefined, false, true])(
      'normalizes the suffix with include_unknown=%s once (gh #75)',
      async (includeUnknown) => {
        reply(
          [
            { key: '2026', key_display_name: '2026', count: 8898 },
            { key: '-111', key_display_name: '-111', count: 230 },
          ],
          148899,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year:include_unknown',
          include_unknown: includeUnknown,
          filters: { 'title.search': 'groundwater' },
        });
        expect(result.isError).toBeFalsy();
        const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
        expect(url.searchParams.get('group_by')).toBe('publication_year:include_unknown');
        const structured = result.structuredContent as AnalyzeResult & { echo: string };
        expect(structured.groups[1]).toEqual({
          key: '-111',
          key_display_name: '-111',
          count: 230,
          is_unknown: true,
        });
        expect(structured.echo).toContain('include_unknown=true');
        expect(textOf(result)).toContain('unknown (no value; key -111): 230');
        expect(textOf(result)).toContain('include_unknown=true');
      },
    );

    it.each([
      [
        [{ key: 'https://openalex.org/languages/ceb', key_display_name: null, count: 58044 }],
        ['https://openalex.org/languages/ceb: 58044'],
      ],
      [
        [
          { key: 'https://openalex.org/languages/en', key_display_name: 'English', count: 140942 },
          { key: 'https://openalex.org/languages/ceb', key_display_name: null, count: 8 },
          { key: 'https://openalex.org/languages/中文', key_display_name: null, count: 6 },
        ],
        [
          'English (https://openalex.org/languages/en): 140942',
          'https://openalex.org/languages/ceb: 8',
          'https://openalex.org/languages/中文: 6',
        ],
      ],
      [
        [{ key: 'unknown', key_display_name: null, count: 230, is_unknown: true }],
        ['unknown (no value; key unknown): 230'],
      ],
    ] as const)(
      'preserves nullable labels and every group through both surfaces: %j (gh #119)',
      async (groups, lines) => {
        // Values captured from language distributions; the null unknown fixture covers the independent flag.
        reply([...groups], 148899);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'language',
          include_unknown: true,
        });
        expect(result.isError).toBeFalsy();
        expect((result.structuredContent as AnalyzeResult).groups).toEqual(groups);
        const content = textOf(result);
        for (const line of lines) {
          expect(content).toContain(line);
        }
        expect(content).not.toContain('null');
      },
    );

    it.each(['key', 'count', undefined] as const)(
      'warns on every effective key page with order %s without suppressing its cursor (gh #108)',
      async (order) => {
        let nextInputCursor = '*';
        for (const [groups, cursor] of [
          [
            [
              { key: 'aa', key_display_name: 'Afar', count: 2 },
              { key: 'ab', key_display_name: 'Abkhaz', count: 1 },
            ],
            'ImFiIg==',
          ],
          [[{ key: '영어', key_display_name: null, count: 1 }], 'Ilx1YzYwMVx1YzViNCI='],
          [[{ key: 'aa', key_display_name: 'Afar', count: 2 }], 'ImFhIg=='],
          [[], 'ImVtcHR5Ig=='],
          [[], null],
        ] as const) {
          reply([...groups], 100, cursor);
          const result = await runToolContract(analyzeTrendsTool, {
            entity_type: 'works',
            group_by: 'language',
            order,
            cursor: nextInputCursor,
            per_page: 2,
          });
          expect(result.isError).toBeFalsy();
          const structured = result.structuredContent as AnalyzeResult & { notice: string };
          expect(structured.meta.next_cursor).toBe(cursor);
          if (cursor !== null) expect(textOf(result)).toContain(cursor);
          expect(structured.groups).toEqual(groups);
          expect(new URL(String(fetchMock.mock.lastCall?.[0])).searchParams.get('cursor')).toBe(
            nextInputCursor,
          );
          if (cursor !== null) nextInputCursor = cursor;
          for (const surface of [structured.notice, textOf(result)]) {
            expect(surface).toContain('wrap');
            expect(surface).toContain('first key repeats');
            expect(surface).toContain('short or empty');
          }
        }
      },
    );

    it('preserves malformed-cursor rejection and its declared recovery on both surfaces', async () => {
      fetchMock.mockImplementationOnce(async () =>
        Response.json({ error: 'Pagination error.', message: 'Invalid cursor' }, { status: 400 }),
      );
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'language',
        cursor: 'malformed-cursor',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'upstream_invalid_params_other',
            recovery: { hint: expect.stringContaining('adjust the request') },
          },
        },
      });
      expect(textOf(result)).toContain('Invalid cursor');
      expect(textOf(result)).toContain('upstream_invalid_params_other');
      expect(textOf(result)).toContain('adjust the request');
    });

    it('keeps key_display_name required while accepting null (gh #119)', () => {
      expect(
        analyzeTrendsTool.output.safeParse({
          meta: { count: 1, groups_count: 1, next_cursor: null },
          groups: [{ key: 'ceb', count: 1 }],
        }).success,
      ).toBe(false);
      expect(
        analyzeTrendsTool.output.safeParse({
          meta: { count: 1, groups_count: 1, next_cursor: null },
          groups: [{ key: 'ceb', key_display_name: null, count: 1 }],
        }).success,
      ).toBe(true);
    });

    it('warns about wrap and stopping in every continuation description (gh #108)', () => {
      for (const description of [
        analyzeTrendsTool.description,
        analyzeTrendsTool.input.shape.order.description,
        analyzeTrendsTool.input.shape.cursor.description,
        analyzeTrendsTool.output.shape.meta.shape.next_cursor.description,
      ]) {
        expect(description).toContain('wrap');
        expect(description).toContain('first key repeats');
        expect(description).toContain('short or empty');
      }
    });

    /**
     * A comma-separated group_by nests up to three levels: each group carries the next level's
     * groups, on both surfaces, and `content[]` renders them as nested bullets. Fixtures are live
     * responses (2026-12-05). (gh #150)
     */
    describe('multi-field group_by (gh #150)', () => {
      const urlOf = () => new URL(String(fetchMock.mock.lastCall?.[0]));
      const noticeOf = (result: { structuredContent?: unknown }) =>
        (result.structuredContent as { notice?: string }).notice ?? '';
      const types = (counts: number[]) =>
        counts.map((count, n) => ({
          key: `https://openalex.org/types/t${n}`,
          key_display_name: `t${n}`,
          count,
        }));

      const YEARS_BY_TYPE = [
        {
          key: '2022',
          key_display_name: '2022',
          count: 1413,
          groups: [
            { key: 'https://openalex.org/types/article', key_display_name: 'article', count: 1029 },
            {
              key: 'https://openalex.org/types/book-chapter',
              key_display_name: 'book-chapter',
              count: 142,
            },
            {
              key: 'https://openalex.org/types/conference-paper',
              key_display_name: 'conference-paper',
              count: 103,
            },
          ],
        },
        {
          key: '2023',
          key_display_name: '2023',
          count: 1395,
          groups: [
            { key: 'https://openalex.org/types/article', key_display_name: 'article', count: 998 },
            {
              key: 'https://openalex.org/types/conference-paper',
              key_display_name: 'conference-paper',
              count: 102,
            },
            {
              key: 'https://openalex.org/types/book-chapter',
              key_display_name: 'book-chapter',
              count: 79,
            },
          ],
        },
      ];

      it('returns three nested groups under each year on both surfaces (request 1)', async () => {
        reply(YEARS_BY_TYPE, 2808);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year,type',
          filters: { 'primary_topic.id': 'T12543', publication_year: '2022..2023' },
          per_page: 3,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('group_by')).toBe('publication_year,type');
        expect(urlOf().searchParams.has('cursor')).toBe(false);
        expect(urlOf().searchParams.has('sort')).toBe(false);
        expect((result.structuredContent as AnalyzeResult).groups).toEqual(YEARS_BY_TYPE);
        const text = textOf(result);
        expect(text).toContain('2808 total entities across 2 top-level groups on this page');
        expect(bulletTree(text)).toEqual([
          {
            text: '2022: 1413',
            children: [
              { text: 'article (https://openalex.org/types/article): 1029', children: [] },
              { text: 'book-chapter (https://openalex.org/types/book-chapter): 142', children: [] },
              {
                text: 'conference-paper (https://openalex.org/types/conference-paper): 103',
                children: [],
              },
            ],
          },
          {
            text: '2023: 1395',
            children: [
              { text: 'article (https://openalex.org/types/article): 998', children: [] },
              {
                text: 'conference-paper (https://openalex.org/types/conference-paper): 102',
                children: [],
              },
              { text: 'book-chapter (https://openalex.org/types/book-chapter): 79', children: [] },
            ],
          },
        ]);
        // Two years is short of per_page, but each year's three types fill it.
        expect(noticeOf(result)).toContain('Each nested level is capped at per_page (3)');
        expect(noticeOf(result)).not.toContain('top 3 groups by count');
      });

      it('sorts every level by key with sort=key:asc and no cursor (request 2)', async () => {
        const groups = [
          {
            key: 'https://openalex.org/types/article',
            key_display_name: 'article',
            count: 2027,
            groups: [
              { key: 'bronze', key_display_name: 'bronze', count: 102 },
              { key: 'closed', key_display_name: 'closed', count: 562 },
              { key: 'diamond', key_display_name: 'diamond', count: 639 },
            ],
          },
          {
            key: 'https://openalex.org/types/book',
            key_display_name: 'book',
            count: 25,
            groups: [
              { key: 'bronze', key_display_name: 'bronze', count: 6 },
              { key: 'closed', key_display_name: 'closed', count: 7 },
              { key: 'diamond', key_display_name: 'diamond', count: 9 },
            ],
          },
          {
            key: 'https://openalex.org/types/book-chapter',
            key_display_name: 'book-chapter',
            count: 221,
            groups: [
              { key: 'bronze', key_display_name: 'bronze', count: 7 },
              { key: 'closed', key_display_name: 'closed', count: 201 },
              { key: 'diamond', key_display_name: 'diamond', count: 1 },
            ],
          },
        ];
        reply(groups, 2808);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'type,oa_status',
          filters: { 'primary_topic.id': 'T12543', publication_year: '2022..2023' },
          order: 'key',
          per_page: 3,
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('sort')).toBe('key:asc');
        expect(urlOf().searchParams.has('cursor')).toBe(false);
        const structured = result.structuredContent as AnalyzeResult & {
          echo: string;
          notice: string;
        };
        expect(structured.meta.next_cursor).toBeNull();
        expect(structured.groups).toEqual(groups);
        expect(structured.echo).toContain('order=key');
        const text = textOf(result);
        expect(bulletTree(text).map((b) => b.children.map((c) => c.text))).toEqual([
          ['bronze: 102', 'closed: 562', 'diamond: 639'],
          ['bronze: 6', 'closed: 7', 'diamond: 9'],
          ['bronze: 7', 'closed: 201', 'diamond: 1'],
        ]);
        for (const surface of [structured.notice, text]) {
          expect(surface).toContain('key-ascending');
          expect(surface).toContain('no further page exists');
          expect(surface).toContain('groups past per_page (3) at any level are not returned');
          // No cursor walk, so no wrap guidance and no next_cursor advice.
          expect(surface).not.toContain('wrap');
          expect(surface).not.toContain('next_cursor');
          expect(surface).not.toContain('top 3 groups by count');
        }
      });

      it('nests a three-field group_by to the third level on both surfaces', async () => {
        const groups = [
          {
            key: '2023',
            key_display_name: '2023',
            count: 1395,
            groups: [
              {
                key: 'https://openalex.org/types/article',
                key_display_name: 'article',
                count: 998,
                groups: [
                  { key: 'diamond', key_display_name: 'diamond', count: 400 },
                  { key: 'closed', key_display_name: 'closed', count: 300 },
                ],
              },
            ],
          },
        ];
        reply(groups, 1395);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year,type,oa_status',
        });

        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('group_by')).toBe('publication_year,type,oa_status');
        const structured = result.structuredContent as AnalyzeResult;
        expect(structured.groups).toEqual(groups);
        expect(structured.groups[0]?.groups?.[0]?.groups?.[0]).not.toHaveProperty('groups');
        // No level holds per_page (200) groups, so no truncation notice.
        expect(noticeOf(result)).toBe('');
        expect(bulletTree(textOf(result))).toEqual([
          {
            text: '2023: 1395',
            children: [
              {
                text: 'article (https://openalex.org/types/article): 998',
                children: [
                  { text: 'diamond: 400', children: [] },
                  { text: 'closed: 300', children: [] },
                ],
              },
            ],
          },
        ]);
      });

      it.each([
        [
          'include_unknown',
          'language,publication_year',
          true,
          'language:include_unknown,publication_year:include_unknown',
        ],
        [
          'a native suffix on the first field alone',
          'language:include_unknown,publication_year',
          false,
          'language:include_unknown,publication_year',
        ],
      ] as const)(
        'flags the top-level unknown language bucket with %s, on both surfaces',
        async (_label, groupBy, includeUnknown, sent) => {
          reply(
            [
              {
                key: 'https://openalex.org/languages/en',
                key_display_name: 'English',
                count: 90,
                groups: [{ key: '2024', key_display_name: '2024', count: 90 }],
              },
              {
                key: 'https://openalex.org/languages/unknown',
                key_display_name: 'unknown',
                count: 10,
                groups: [{ key: '2024', key_display_name: '2024', count: 10 }],
              },
            ],
            100,
          );
          const result = await runToolContract(analyzeTrendsTool, {
            entity_type: 'works',
            group_by: groupBy,
            include_unknown: includeUnknown,
          });

          expect(result.isError).toBeFalsy();
          expect(urlOf().searchParams.get('group_by')).toBe(sent);
          const structured = result.structuredContent as AnalyzeResult & { echo: string };
          expect(structured.groups[1]).toMatchObject({
            key: 'https://openalex.org/languages/unknown',
            is_unknown: true,
          });
          expect(structured.groups[0]).not.toHaveProperty('is_unknown');
          expect(structured.echo).toContain('include_unknown=true');
          expect(bulletTree(textOf(result)).map((b) => b.text)).toEqual([
            'English (https://openalex.org/languages/en): 90',
            'unknown (no value; key https://openalex.org/languages/unknown): 10',
          ]);
        },
      );

      it.each([
        'authorships.countries,oa_status',
        'oa_status,authorships.countries:include_unknown',
      ])('discloses the first-100-authorships cap for %s on both surfaces', async (groupBy) => {
        reply(
          [
            {
              key: 'gold',
              key_display_name: 'gold',
              count: 3,
              groups: [
                {
                  key: 'https://openalex.org/countries/US',
                  key_display_name: 'United States',
                  count: 3,
                },
              ],
            },
          ],
          3,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: groupBy,
        });
        expect(result.isError).toBeFalsy();
        for (const surface of [noticeOf(result), textOf(result)]) {
          expect(surface).toMatch(/first 100 authorships/);
          expect(surface).toContain('authorships.institutions.country_code');
        }
      });

      it('replaces the key-order advice on a full count-order page with the per-level cap', async () => {
        reply(
          [
            { key: '2024', key_display_name: '2024', count: 50, groups: types([30, 20]) },
            { key: '2023', key_display_name: '2023', count: 40, groups: types([25]) },
          ],
          90,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year,type',
          per_page: 2,
        });
        expect(result.isError).toBeFalsy();
        for (const surface of [noticeOf(result), textOf(result)]) {
          expect(surface).toContain('Showing the top 2 groups by count');
          expect(surface).toContain('any omitted top-level group has count ≤ 40');
          expect(surface).toContain('Each nested level is also capped at per_page (2)');
          expect(surface).not.toContain('order: "key"');
        }
      });

      it('flags a full nested list when the top level is short', async () => {
        reply(
          [
            { key: '2024', key_display_name: '2024', count: 60, groups: types([30, 20, 10]) },
            { key: '2023', key_display_name: '2023', count: 5, groups: types([5]) },
          ],
          65,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year,type',
          per_page: 3,
        });
        expect(result.isError).toBeFalsy();
        for (const surface of [noticeOf(result), textOf(result)]) {
          expect(surface).toContain('Each nested level is capped at per_page (3)');
          expect(surface).not.toContain('top 3 groups by count');
          expect(surface).not.toContain('order: "key"');
        }
      });

      it('reports an empty multi-field page as no groups', async () => {
        reply([], 0);
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year,type',
          order: 'key',
        });
        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('sort')).toBe('key:asc');
        expect(textOf(result)).toContain('No groups found');
        expect(noticeOf(result)).toContain('No groups returned');
        expect(noticeOf(result)).not.toContain('no further page');
      });

      it.each([
        [
          'a boolean field',
          { group_by: 'is_oa,type' },
          "Field 'is_oa' is not supported in a multi-dimensional group_by. Combine plain group-able fields instead.",
        ],
        [
          'a boolean field under order "key"',
          { group_by: 'is_oa,type', order: 'key' },
          "Field 'is_oa' is not supported in a multi-dimensional group_by. Combine plain group-able fields instead.",
        ],
        [
          'a fourth field',
          { group_by: 'publication_year,type,oa_status,language' },
          'group_by supports at most 3 dimensions; got 4.',
        ],
        [
          'a caller cursor',
          { group_by: 'type,oa_status', cursor: 'IjE0MDAi' },
          'Cursor pagination is not supported with multi-dimensional group_by.',
        ],
      ] as const)(
        'returns the OpenAlex refusal of %s as InvalidParams on both surfaces',
        async (_label, input, message) => {
          fetchMock.mockImplementationOnce(async () =>
            Response.json({ error: 'Invalid query parameters error.', message }, { status: 400 }),
          );
          const result = await runToolContract(analyzeTrendsTool, {
            entity_type: 'works',
            ...input,
          });
          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(urlOf().searchParams.get('cursor')).toBe('cursor' in input ? input.cursor : null);
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.InvalidParams,
              data: { reason: 'upstream_invalid_params_other' },
            },
          });
          expect(textOf(result)).toContain(message);
        },
      );

      /**
       * Regression pin: a single-field call sends the query it always has and renders the same
       * text and notice, byte for byte — flat lines, no bullets, no `groups` key.
       */
      it('keeps a single-field call byte-identical on the wire and both surfaces', async () => {
        reply(
          [
            { key: '2024', key_display_name: '2024', count: 300 },
            { key: '2023', key_display_name: '2023', count: 250 },
            { key: '2022', key_display_name: '2022', count: 200 },
          ],
          835,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year',
          per_page: 3,
        });
        expect(result.isError).toBeFalsy();
        expect(urlOf().searchParams.get('group_by')).toBe('publication_year');
        expect(urlOf().searchParams.get('per_page')).toBe('3');
        for (const absent of ['sort', 'cursor', 'filter']) {
          expect(urlOf().searchParams.has(absent)).toBe(false);
        }
        const structured = result.structuredContent as AnalyzeResult & { notice: string };
        expect(structured.groups.every((g) => !('groups' in g))).toBe(true);
        expect(structured.notice).toBe(
          'Showing the top 3 groups by count. Smallest shown has count = 200; any omitted group has count ≤ 200. Narrow with `filters`, raise `per_page` (max 200), or enumerate all with `order: "key"`.',
        );
        const formatted = analyzeTrendsTool.format?.(structured) ?? [];
        expect((formatted[0] as { text: string }).text).toBe(
          '835 total entities across 3 groups on this page:\n\n2022: 200\n2023: 250\n2024: 300',
        );
      });

      it.each([
        ['works', 'authorships.institutions.country_code', 3524],
        ['authors', 'last_known_institutions.country_code', 45446770],
      ] as const)(
        'flags the /countries/UNKNOWN bucket of %s %s on both surfaces (gh #157)',
        async (entityType, groupBy, count) => {
          reply(
            [
              {
                key: 'https://openalex.org/countries/UNKNOWN',
                key_display_name: 'unknown',
                count,
              },
              {
                key: 'https://openalex.org/countries/US',
                key_display_name: 'United States',
                count: 9,
              },
            ],
            count + 9,
          );
          const result = await runToolContract(analyzeTrendsTool, {
            entity_type: entityType,
            group_by: groupBy,
            include_unknown: true,
            per_page: 5,
          });
          expect(result.isError).toBeFalsy();
          expect(urlOf().pathname).toBe(`/${entityType}`);
          expect((result.structuredContent as AnalyzeResult).groups[0]).toEqual({
            key: 'https://openalex.org/countries/UNKNOWN',
            key_display_name: 'unknown',
            count,
            is_unknown: true,
          });
          expect(textOf(result)).toContain(
            `unknown (no value; key https://openalex.org/countries/UNKNOWN): ${count}`,
          );
        },
      );

      it('flags no country bucket with include_unknown off (gh #157)', async () => {
        reply(
          [
            {
              key: 'https://openalex.org/countries/UNKNOWN',
              key_display_name: 'unknown',
              count: 7,
            },
          ],
          7,
        );
        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'authorships.institutions.country_code',
        });
        expect((result.structuredContent as AnalyzeResult).groups[0]).not.toHaveProperty(
          'is_unknown',
        );
        expect(textOf(result)).toContain('unknown (https://openalex.org/countries/UNKNOWN): 7');
      });

      it('states the per-level page and top-level count in the descriptions', () => {
        expect(analyzeTrendsTool.input.shape.group_by.description).toMatch(/up to three/i);
        expect(analyzeTrendsTool.input.shape.per_page.description).toMatch(/every level/i);
        expect(analyzeTrendsTool.input.shape.order.description).toMatch(
          /several group_by fields[^.]*"key" orders every level by key on one page/,
        );
        expect(analyzeTrendsTool.input.shape.cursor.description).toContain(
          'A multi-field group_by takes no cursor',
        );
        expect(analyzeTrendsTool.description).toMatch(/nest/i);
      });
    });
  });

  /**
   * The filter path is shared by every filter-taking tool; this proves the tool reaches it with
   * the caller's filters and that the request carries what the service built, as sent. The
   * value table itself lives in the service suite.
   */
  describe('filters on the wire through the real service (gh #107, #101)', () => {
    it.each(['title.search', 'abstract.search.exact', 'type'])(
      'rejects an unmatched quote on %s before any request',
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

    async function run(filters: Record<string, string>, entityType: 'works' | 'funders' = 'works') {
      const fetchMock = vi.fn((input: unknown) => {
        const url = new URL(String(input));
        return url.hostname === 'api.openalex.org' && url.pathname === `/${entityType}`
          ? Promise.resolve(answerFor(url, { meta: { count: 0 }, group_by: [] }))
          : Promise.reject(new Error(`unmocked fetch: ${url.href}`));
      });
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockAnalyze.mockImplementation((...args: unknown[]) =>
        service.analyze(...(args as Parameters<typeof service.analyze>)),
      );

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: entityType,
        group_by: 'is_oa',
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

    it('sends converted country and language values, echoing the caller spelling', async () => {
      const filters = { 'authorships.institutions.country_code': 'DEU+FRA', language: 'English' };
      const { result, sentFilter } = await run(filters);

      expect(result.isError).toBeFalsy();
      expect(sentFilter()).toBe(
        'filter=authorships.institutions.country_code%3ADE+FR%2Clanguage%3Aen',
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
      expect(textOf(result)).toContain('"Narnia" is not a country code');
      expect(textOf(result)).toContain('invalid_country_code');
    });

    it('declares invalid_country_code as a service-thrown ValidationError', () => {
      const entry = analyzeTrendsTool.errors?.find((e) => e.reason === 'invalid_country_code');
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
      expectUnknownCollectionFailure(result, analyzeTrendsTool, (failed) =>
        renderedText(textOf(failed)),
      );
    });

    it('lists the country groups in both recoveries that take one (gh #189)', () => {
      expectCountryGroupRecoveries(analyzeTrendsTool);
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
      expect(renderedText(textOf(result))).toContain('mixes "|" (OR) with an AND operator');
      expect(renderedText(textOf(result))).toContain('mixed_and_or_in_filter_value');
    });

    it('declares mixed_and_or_in_filter_value as a service-thrown ValidationError', () => {
      const entry = analyzeTrendsTool.errors?.find(
        (e) => e.reason === 'mixed_and_or_in_filter_value',
      );
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    /**
     * A double quote inside a value sent as a quoted phrase would end the phrase early, and
     * OpenAlex would read the text after it as further clauses. The value is refused before the
     * request, under the recovery this tool's contract declares.
     */
    it('refuses a quoted-phrase filter value carrying a stray double quote before any request', async () => {
      const { fetchMock, result } = await run({
        'title.search.exact': 'cats", is_oa:false, title.search:"dogs',
      });

      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'quote_in_filter_value',
            recovery: {
              hint: expect.stringContaining('a phrase is matched without quoting its own text'),
            },
          },
        },
      });
      expect(textOf(result)).toContain('quote_in_filter_value');
      const entry = analyzeTrendsTool.errors?.find((e) => e.reason === 'quote_in_filter_value');
      expect(entry).toMatchObject({ code: JsonRpcErrorCode.ValidationError, thrownBy: 'service' });
    });

    it.each(FILTER_PREFLIGHT_CASES)(
      'fails $reason before any request, with its declared recovery (gh #178, #179)',
      async (testCase) => {
        const outcome = await run(testCase.filters, testCase.entityType);
        expectFilterPreflightFailure(outcome, analyzeTrendsTool, testCase, (result) =>
          renderedText(textOf(result)),
        );
      },
    );

    it('says a Wikidata list too long for every spelling went out in one (gh #182)', async () => {
      const { result } = await run({ 'ids.wikidata': wikidataPages(26) }, 'funders');
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(STORED_WIKIDATA_LIST_NOTICE),
      });
      expect(textOf(result)).toContain(STORED_WIKIDATA_LIST_NOTICE);

      const short = await run({ 'ids.wikidata': wikidataPages(25) }, 'funders');
      expect(short.result.isError).toBeFalsy();
      expect(textOf(short.result)).not.toContain('every spelling');
    });

    it('sends a bare ROR as its URL, and says so when a list has no room for them (gh #185)', async () => {
      const short = await run(bareRorFilters('a'), 'funders');
      expect(short.result.isError).toBeFalsy();
      expect(String(short.fetchMock.mock.calls[0]?.[0])).toContain('https%3A%2F%2Fror.org%2F');
      expect(textOf(short.result)).not.toContain('longer than OpenAlex accepts');

      const { fetchMock, result } = await run(bareRorFilters(), 'funders');
      expect(result.isError).toBeFalsy();
      expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain('ror.org');
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(UNMATCHED_ROR_NOTICE),
      });
      expect(result.structuredContent).not.toHaveProperty('unmatchedRorKeys');
      expect(textOf(result)).toContain(UNMATCHED_ROR_NOTICE);
    });

    /** The rewrite table lives in the service suite; these prove this tool reaches it. */
    describe('numeric ranges (gh #133)', () => {
      const RANGE_RECOVERY =
        'Write the bound as a non-negative decimal number: >=N, <=N, >N, <N, a..b, a.., or ..b, low bound first. "!" negates an exact value or a closed range a..b on every numeric field.';

      it('sends "2020..2022" on publication_year as the hyphen range "2020-2022"', async () => {
        const { fetchMock, result } = await run({ publication_year: '2020..2022' });
        expect(result.isError).toBeFalsy();
        expect(fetchMock).toHaveBeenCalled();
        for (const [input] of fetchMock.mock.calls) {
          expect(new URL(String(input)).searchParams.get('filter')).toBe(
            'publication_year:2020-2022',
          );
        }
      });

      it('refuses a reversed range as invalid_range_in_filter_value before any request', async () => {
        const { fetchMock, result } = await run({ publication_year: '2024..2020' });
        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: expect.stringContaining('Filter "publication_year" value "2024..2020"'),
            data: { reason: 'invalid_range_in_filter_value', recovery: { hint: RANGE_RECOVERY } },
          },
        });
        const text = renderedText(textOf(result));
        expect(text).toContain('Filter "publication_year" value "2024..2020"');
        expect(text).toContain(RANGE_RECOVERY);
        expect(text).toContain('invalid_range_in_filter_value');
      });

      it('declares invalid_range_in_filter_value as a service-thrown ValidationError', () => {
        const entry = analyzeTrendsTool.errors?.find(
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
   * `corpus`, `include_pulled`, and `include_parts` widen OpenAlex's default works view before
   * aggregation. These run the real service over a stubbed `fetch`, so the URLs pinned are the
   * ones that ship. (gh #149)
   */
  describe('works view inputs (gh #149)', () => {
    const fetchMock = vi.fn<typeof fetch>();
    const groups = [
      { key: 'https://openalex.org/types/article', key_display_name: 'article', count: 5 },
      { key: 'https://openalex.org/types/dataset', key_display_name: 'dataset', count: 3 },
    ];

    beforeEach(async () => {
      fetchMock.mockReset();
      fetchMock.mockImplementation(async () =>
        Response.json({ meta: { count: 8, groups_count: 2, next_cursor: null }, group_by: groups }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const actual = await vi.importActual<
        typeof import('@/services/openalex/openalex-service.js')
      >('@/services/openalex/openalex-service.js');
      actual.initOpenAlexService();
      const service = actual.getOpenAlexService();
      mockAnalyze.mockImplementation((...args: unknown[]) =>
        service.analyze(...(args as Parameters<typeof service.analyze>)),
      );
    });

    afterEach(() => vi.unstubAllGlobals());

    /** Each request's query string without credentials, so the pin reads the same everywhere. */
    const queries = () =>
      fetchMock.mock.calls.map(([input]) => {
        const params = new URL(String(input)).searchParams;
        params.delete('api_key');
        params.delete('mailto');
        return params.toString();
      });

    const call = (args: Record<string, unknown>) =>
      runToolContract(analyzeTrendsTool, args as never);

    describe('omitted: requests and surfaces are unchanged', () => {
      it('keeps a filtered works group_by byte-identical on the wire and both surfaces', async () => {
        const result = await call({
          entity_type: 'works',
          group_by: 'type',
          filters: { publication_year: '2020' },
          per_page: 2,
        });
        const structured = result.structuredContent as Record<string, unknown>;
        const echo = 'entity_type=works | group_by="type" | filters={"publication_year":"2020"}';

        expect(result.isError).toBeFalsy();
        expect(queries()).toEqual(['group_by=type&filter=publication_year%3A2020&per_page=2']);
        expect(structured.echo).toBe(echo);
        expect(structured.meta).toEqual({ count: 8, groups_count: 2, next_cursor: null });
        expect(textOf(result)).toContain(`**Query:** \`${echo}\``);
      });

      it('groups authors without a works view parameter', async () => {
        const result = await call({ entity_type: 'authors', group_by: 'has_orcid' });

        expect(result.isError).toBeFalsy();
        expect(queries()).toEqual(['group_by=has_orcid&per_page=200']);
      });
    });

    it.each([
      [{ corpus: 'core' }, 'corpus=core', 'corpus=core'],
      [{ corpus: 'expansion' }, 'corpus=expansion', 'corpus=expansion'],
      [{ corpus: 'all' }, 'corpus=all', 'corpus=all'],
      [{ include_pulled: true }, 'include_pulled=true', 'include_pulled=true'],
      [{ include_pulled: false }, 'include_pulled=false', 'include_pulled=false'],
      [{ include_parts: true }, 'include_parts=true', 'include_parts=true'],
      [{ include_parts: false }, 'include_parts=false', 'include_parts=false'],
      [
        { include_parts: false, include_pulled: true, corpus: 'all' },
        'corpus=all&include_pulled=true&include_parts=false',
        'corpus=all | include_pulled=true | include_parts=false',
      ],
    ])(
      'sends %j before aggregation and echoes it on both surfaces',
      async (view, onWire, echoed) => {
        const result = await call({
          entity_type: 'works',
          group_by: 'type',
          filters: { is_retracted: 'true' },
          per_page: 2,
          ...view,
        });
        const structured = result.structuredContent as Record<string, unknown>;
        const echo = `entity_type=works | group_by="type" | filters={"is_retracted":"true"} | ${echoed}`;

        expect(result.isError).toBeFalsy();
        expect(queries()).toEqual([
          `group_by=type&filter=is_retracted%3Atrue&${onWire}&per_page=2`,
        ]);
        expect(structured.echo).toBe(echo);
        expect(structured.totalCount).toBe(8);
        expect(textOf(result)).toContain(`**Query:** \`${echo}\``);
      },
    );

    it('sends the view again on a key walk with a cursor', async () => {
      const result = await call({
        entity_type: 'works',
        group_by: 'publication_year',
        cursor: 'IjE0MDAi',
        corpus: 'all',
      });

      expect(result.isError).toBeFalsy();
      expect(queries()).toEqual([
        'group_by=publication_year&corpus=all&per_page=200&cursor=IjE0MDAi',
      ]);
      expect((result.structuredContent as { echo: string }).echo).toBe(
        'entity_type=works | group_by="publication_year" | corpus=all | order=key',
      );
    });

    it('names the view in the no-groups notice of an empty first page', async () => {
      fetchMock.mockImplementation(async () =>
        Response.json({ meta: { count: 0, groups_count: 0, next_cursor: null }, group_by: [] }),
      );
      const result = await call({ entity_type: 'works', group_by: 'type', corpus: 'expansion' });
      const expected =
        'No groups returned for entity_type=works | group_by="type" | corpus=expansion. Try removing filters or grouping by a different field.';

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(renderedText(notice)).toBe(expected);
      expect(renderedText(textOf(result))).toContain(expected);
    });

    describe('works_only_input', () => {
      const RECOVERY =
        'Drop corpus, include_pulled, and include_parts, or aggregate works: only works have an expansion corpus, pulled works, and components.';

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
        'rejects a %s group_by carrying %j before any request, on both surfaces',
        async (entityType, view, inputs, lead) => {
          const result = await call({ entity_type: entityType, group_by: 'type', ...view });
          const message = `${lead} to works only — entity_type is "${entityType}".`;

          expect(result.isError).toBe(true);
          expect(fetchMock).not.toHaveBeenCalled();
          expect(result.structuredContent).toMatchObject({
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
          const shown = renderedText(textOf(result));
          expect(shown).toContain(message);
          expect(shown).toContain(RECOVERY);
          expect(shown).toContain('works_only_input');
        },
      );

      it('declares the reason last, as a handler-local ValidationError', () => {
        const errors = analyzeTrendsTool.errors ?? [];
        expect(errors.at(-1)).toMatchObject({
          reason: 'works_only_input',
          code: JsonRpcErrorCode.ValidationError,
          recovery: RECOVERY,
        });
        expect(errors.at(-1)).not.toHaveProperty('thrownBy');
      });
    });

    it.each([
      [{ corpus: 'bogus' }, 'corpus: Invalid option: expected one of "core"|"expansion"|"all"'],
      [{ include_pulled: 'maybe' }, 'include_pulled: Invalid input: expected boolean'],
      [{ include_parts: 1 }, 'include_parts: Invalid input: expected boolean'],
    ])('rejects %j before any request', async (view, issue) => {
      const result = await call({ entity_type: 'works', group_by: 'type', ...view });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(renderedText(textOf(result))).toContain(issue);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('describes the default view and the cursor rule', () => {
      const { corpus, include_pulled, include_parts, cursor } = analyzeTrendsTool.input.shape;
      expect(
        z.toJSONSchema(analyzeTrendsTool.input, { io: 'input' }).properties?.corpus,
      ).toMatchObject({
        enum: ['core', 'expansion', 'all'],
      });
      for (const field of [corpus, include_pulled, include_parts]) {
        expect(field.description).toMatch(/default view/);
        expect(field.description).toMatch(/cursor/);
        expect(field.description).toMatch(/works_only_input/);
      }
      expect(corpus.description).toMatch(/expansion/);
      expect(include_pulled.description).toMatch(/retracted, withdrawn, or removed/);
      expect(include_parts.description).toMatch(/components of other works/);
      expect(cursor.description).toMatch(/corpus/);
      const echo = analyzeTrendsTool.enrichment?.echo.description ?? '';
      expect(echo).toMatch(/corpus/);
    });
  });

  /** Root-key aliases reach their targets exactly as the canonical keys do. (gh #138) */
  describe('input aliases (gh #138)', () => {
    /** Arguments as a client sends them: untyped, so the alias keys reach the framework's parse. */
    const call = (args: Record<string, unknown>) =>
      runToolContract(analyzeTrendsTool, args as never);

    it('reads entity as entity_type and limit as per_page', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 2, groups_count: 2, next_cursor: null },
        groups: [
          { key: 'true', key_display_name: 'true', count: 2 },
          { key: 'false', key_display_name: 'false', count: 1 },
        ],
      });
      const result = await call({ entity: 'works', group_by: 'is_oa', limit: 2 });
      expect(result.isError).toBeFalsy();
      expect(mockAnalyze).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'works', groupBy: 'is_oa', perPage: 2 }),
        expect.anything(),
      );
    });

    it.each([
      [
        { entity: 'works', entity_type: 'works', group_by: 'type' },
        'entity is an alias of entity_type',
      ],
      [
        { entity_type: 'works', group_by: 'type', limit: 5, per_page: 5 },
        'limit is an alias of per_page',
      ],
    ])('rejects an alias sent beside its target: %j', async (args, hint) => {
      const result = await call(args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(`${hint}; send one of them, not both.`);
      expect(mockAnalyze).not.toHaveBeenCalled();
    });
  });

  /**
   * Fixed-bucket `group_by` fields ignore `per_page` and return all buckets on one page;
   * `meta.groups_count` reconciles to `groups.length` on both surfaces, and `notice` discloses
   * when `groups.length > appliedPerPage` without firing the count-truncation notice. (gh #161)
   */
  describe('fixed-bucket groups_count reconciliation and over-per_page notice (gh #161)', () => {
    const CONTINENTS = [
      { key: 'Q48', key_display_name: 'Asia', count: 23976829 },
      { key: 'Q46', key_display_name: 'Europe', count: 13603770 },
      { key: 'Q49', key_display_name: 'North America', count: 10266879 },
      { key: 'Q18', key_display_name: 'South America', count: 4425723 },
      { key: 'Q15', key_display_name: 'Africa', count: 2136755 },
      { key: 'Q55643', key_display_name: 'Oceania', count: 805604 },
      { key: 'Q51', key_display_name: 'Antarctica', count: 5 },
    ];
    const VERSIONS = [
      { key: 'publishedVersion', key_display_name: 'publishedVersion', count: 187366599 },
      { key: 'submittedVersion', key_display_name: 'submittedVersion', count: 72116562 },
      { key: 'acceptedVersion', key_display_name: 'acceptedVersion', count: 4872154 },
    ];
    const BOOLEANS = [
      { key: 'false', key_display_name: 'false', count: 182364174 },
      { key: 'true', key_display_name: 'true', count: 117421042 },
    ];

    it.each([
      [
        'authors continent at per_page: 3',
        'authors',
        'last_known_institutions.continent',
        3,
        100733075,
        CONTINENTS,
      ],
      ['works version at per_page: 2', 'works', 'version', 2, 299785216, VERSIONS],
      ['works is_oa at per_page: 1', 'works', 'is_oa', 1, 299785216, BOOLEANS],
    ] as const)(
      'reconciles groups_count and discloses over-per_page rows for %s without truncation notice',
      async (_label, entityType, groupBy, perPage, count, groups) => {
        // Deliberately pass a mismatched meta.groups_count (perPage) to prove reconciliation too.
        mockAnalyze.mockResolvedValue({
          meta: { count, groups_count: perPage, next_cursor: null },
          groups: [...groups],
        });

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: entityType,
          group_by: groupBy,
          per_page: perPage,
        });

        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as {
          meta: { count: number; groups_count: number | null; next_cursor: string | null };
          groups: unknown[];
          notice?: string;
        };
        expect(structured.meta.groups_count).toBe(groups.length);
        expect(structured.notice).toContain(`per_page (${perPage})`);
        expect(structured.notice).toContain(`all ${groups.length} groups`);
        expect(structured.notice).toContain('none omitted');
        expect(structured.notice).not.toContain('Showing the top');

        const text = textOf(result);
        expect(text).toContain(
          `${count} total entities across ${groups.length} groups on this page:`,
        );
        expect(text).toContain(structured.notice ?? '');
        expect(text).not.toContain('Showing the top');
      },
    );

    it('composes over-per_page notice cleanly with rank_by unranked-field notice and filter repairs', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 100733075, groups_count: 3, next_cursor: null },
        groups: CONTINENTS,
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'authors',
        group_by: 'last_known_institutions.continent',
        filters: { works_count: 10, has_orcid: true } as never,
        rank_by: { field: 'works_count', stat: 'sum' },
        per_page: 3,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        meta: { groups_count: number | null };
        notice?: string;
      };
      expect(structured.meta.groups_count).toBe(7);
      expect(structured.notice).toContain('has_orcid');
      expect(structured.notice).toContain('OpenAlex returned no sum_works_count for this group_by');
      expect(structured.notice).toContain('per_page (3)');
      expect(structured.notice).toContain('all 7 groups');
      expect(structured.notice).not.toContain('Showing the top');
      expect(textOf(result)).toContain(structured.notice ?? '');
    });

    it('does not emit over-per_page notice when groups.length === per_page or < per_page', async () => {
      // Equal boundary: normal truncation notice still fires, over-per_page notice does not.
      mockAnalyze.mockResolvedValue({
        meta: { count: 299785216, groups_count: 2, next_cursor: null },
        groups: VERSIONS.slice(0, 2),
      });
      const equal = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'open_access.oa_status',
        per_page: 2,
      });
      const equalNotice = (equal.structuredContent as { notice?: string }).notice ?? '';
      expect(equalNotice).toContain('Showing the top 2 groups by count.');
      expect(equalNotice).not.toContain('ignored per_page');

      // Less-than boundary: neither truncation nor over-per_page notice fires.
      mockAnalyze.mockResolvedValue({
        meta: { count: 100733075, groups_count: 7, next_cursor: null },
        groups: CONTINENTS,
      });
      const under = await runToolContract(analyzeTrendsTool, {
        entity_type: 'authors',
        group_by: 'last_known_institutions.continent',
        per_page: 10,
      });
      expect((under.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    it('reconciles empty-page groups_count to 0 on both surfaces even when service returned nonzero', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 75, groups_count: 2, next_cursor: null },
        groups: [],
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'publication_year',
      });

      expect(result.isError).toBeFalsy();
      expect(
        (result.structuredContent as { meta: { groups_count: number | null } }).meta.groups_count,
      ).toBe(0);
      expect(textOf(result)).toContain('No groups found. (count=75, groups_count=0)');
    });
  });

  describe('blank optional enums (gh #162)', () => {
    it('reads order: "" and corpus: "" as unset, matching omitted inputs with no notice', async () => {
      const response: AnalyzeResult = {
        meta: { count: 10, groups_count: 1, next_cursor: null },
        groups: [{ key: 'article', key_display_name: 'article', count: 10 }],
      };
      mockAnalyze.mockResolvedValue(response);

      const omitted = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'type',
      });
      const omittedParams = (mockAnalyze.mock.calls as unknown[][])[0]?.[0];

      mockAnalyze.mockClear();
      const blank = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'type',
        order: '' as never,
        corpus: '' as never,
      });

      expect(blank.isError).toBeFalsy();
      expect((mockAnalyze.mock.calls as unknown[][])[0]?.[0]).toEqual(omittedParams);
      expect(blank.structuredContent).toEqual(omitted.structuredContent);
      expect(textOf(blank)).toBe(textOf(omitted));
      expect((blank.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    it('does not fail rank_by_with_order when rank_by is paired with order: ""', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 10, groups_count: 1, next_cursor: null },
        groups: [
          {
            key: 'article',
            key_display_name: 'article',
            count: 10,
            metric: { name: 'sum_cited_by_count', value: 100 },
          },
        ],
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'type',
        rank_by: { field: 'cited_by_count', stat: 'sum' },
        order: '' as never,
      });

      expect(result.isError).toBeFalsy();
      expect(mockAnalyze).toHaveBeenCalledWith(
        expect.objectContaining({
          order: undefined,
          rankBy: { field: 'cited_by_count', stat: 'sum' },
        }),
        expect.anything(),
      );
      expect(textOf(result)).toContain('ranked by sum_cited_by_count');
    });

    it('does not fail works_only_input on authors when corpus is ""', async () => {
      mockAnalyze.mockResolvedValue({
        meta: { count: 5, groups_count: 1, next_cursor: null },
        groups: [{ key: 'Q49', key_display_name: 'North America', count: 5 }],
      });

      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'authors',
        group_by: 'last_known_institutions.continent',
        corpus: '' as never,
      });

      expect(result.isError).toBeFalsy();
      expect(mockAnalyze).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: 'authors', corpus: undefined }),
        expect.anything(),
      );
      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    it.each([
      ['entity_type', { entity_type: '', group_by: 'type' }],
      [
        'rank_by.stat',
        { entity_type: 'works', group_by: 'type', rank_by: { field: 'cited_by_count', stat: '' } },
      ],
    ] as const)('still rejects "" on required enum %s', async (_label, args) => {
      const result = await runToolContract(analyzeTrendsTool, args as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('Invalid option'),
          data: { reason: 'invalid_arguments' },
        },
      });
    });

    it('rejects whitespace-only order: "   " with Invalid option', async () => {
      const result = await runToolContract(analyzeTrendsTool, {
        entity_type: 'works',
        group_by: 'type',
        order: '   ' as never,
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
