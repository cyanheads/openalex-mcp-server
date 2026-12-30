/**
 * @fileoverview Tests for OpenAlexService — exercises normalizeId, buildFilterString,
 * reconstructAbstract, and error handling through the public API with mocked fetch.
 * @module services/openalex/openalex-service.test
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { type ErrorContract, JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseNativeFilters, storedWikidataListNotice } from '@/services/openalex/filter-values.js';
import {
  type AutocompleteEntityType,
  DEFAULT_SELECT,
  type EntityType,
} from '@/services/openalex/types.js';
import { STORED_WIKIDATA_LIST_NOTICE, wikidataPages } from '../../helpers/filter-preflight.js';
import { renderedText } from '../../helpers/markdown.js';
import { runToolContract } from '../../helpers/run-tool-contract.js';

/** The `structuredContent.error` a failed tool call returns. */
interface ErrorEnvelope {
  code: number;
  data: Record<string, unknown>;
  message: string;
}

/**
 * Run `call` inside a throwaway tool that declares `errors`, through `runToolContract`, and
 * return the error envelope a client receives. The service puts only `data.reason` on a throw;
 * the framework fills the matching entry's recovery from the calling tool's contract, so a
 * recovery assertion reads the envelope rather than the service throw.
 */
async function failThroughContract(
  errors: readonly ErrorContract[],
  call: (ctx: Context) => Promise<unknown>,
): Promise<ErrorEnvelope> {
  const probe = tool('contract_probe', {
    description: 'Runs one service call under a declared error contract.',
    input: z.object({}),
    output: z.object({}),
    errors,
    async handler(_input, ctx) {
      await call(ctx);
      return {};
    },
  });
  const result = await runToolContract(probe, {});
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: ErrorEnvelope }).error;
}

/** The `X-RateLimit-*` header trio OpenAlex emits on every successful response. */
function budgetHeaders(values: {
  cost: number;
  remaining: number;
  reset: number;
}): Record<string, string> {
  return {
    'x-ratelimit-cost-usd': String(values.cost),
    'x-ratelimit-remaining-usd': String(values.remaining),
    'x-ratelimit-reset': String(values.reset),
  };
}

/**
 * Spy the framework's module `logger`, which the service writes its per-response metrics through.
 * Returns a reader for the `extra` fields of each `OpenAlex response metrics` record so far, and
 * of the whole context each was written with.
 */
async function spyMetricsRecords() {
  const { logger } = await import('@cyanheads/mcp-ts-core/utils');
  const info = vi.spyOn(logger, 'info');
  const contexts = () =>
    info.mock.calls
      .filter(([msg]) => msg === 'OpenAlex response metrics')
      .map(([, context]) => context as { extra?: Record<string, unknown>; requestId?: string });
  return { contexts, records: () => contexts().map((context) => context.extra ?? {}) };
}

const mockConfig = vi.hoisted(() => ({
  apiKey: 'test-key',
  baseUrl: 'https://api.openalex.org',
  mailto: '',
}));

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ ...mockConfig }),
}));

/** Capture the URL from the most recent fetch call. */
function lastFetchUrl(): URL {
  const call = vi.mocked(globalThis.fetch).mock.lastCall;
  if (!call) throw new Error('fetch was not called');
  return new URL(call[0] as string);
}

/** Find the first fetch URL matching `predicate`. Sample searches issue two parallel
 * calls (sample + population) — use this to pick the one under test. */
function findFetchUrl(predicate: (url: URL) => boolean): URL {
  const calls = vi.mocked(globalThis.fetch).mock.calls;
  for (const call of calls) {
    const url = new URL(call[0] as string);
    if (predicate(url)) return url;
  }
  throw new Error('no fetch call matched predicate');
}

/** A JSON response for a routed fetch. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The HTML page OpenAlex serves for a by-ID path that addresses nothing. */
function html404(): Response {
  return new Response('<!doctype html><title>404 Not Found</title>', {
    status: 404,
    headers: { 'Content-Type': 'text/html' },
  });
}

/**
 * Answer each `api.openalex.org` request from `routes`, keyed by path. Any other host, and any
 * path the case did not list, rejects — so a request the code under test should never make
 * fails the case instead of reading a default body.
 */
function routeFetch(routes: Record<string, (url: URL) => Response>): void {
  vi.mocked(globalThis.fetch).mockImplementation((input) => {
    const url = new URL(String(input));
    const route = url.hostname === 'api.openalex.org' ? routes[url.pathname] : undefined;
    return route
      ? Promise.resolve(route(url))
      : Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
  });
}

describe('OpenAlexService', () => {
  beforeEach(() => {
    // Each call gets a fresh Response — parallel fetches (e.g., sample + population
    // lookup) would otherwise reuse the same body and hit `Body already used`.
    vi.stubGlobal(
      'fetch',
      vi.fn<() => Promise<Response>>().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ meta: { count: 0, per_page: 25 }, results: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      ),
    );
  });

  afterEach(() => {
    mockConfig.apiKey = 'test-key';
    mockConfig.mailto = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  type Service = Awaited<ReturnType<typeof getService>>;

  async function getService() {
    const { initOpenAlexService, getOpenAlexService } = await import(
      '@/services/openalex/openalex-service.js'
    );
    initOpenAlexService();
    return getOpenAlexService();
  }

  // --- Singleton lifecycle ---

  it('throws when accessed before initialization', async () => {
    const { getOpenAlexService } = await import('@/services/openalex/openalex-service.js');
    expect(() => getOpenAlexService()).toThrow(/not initialized/);
  });

  // --- Field catalog smoke test (gh #40) ---

  describe('getFieldCatalog', () => {
    const ENTITY_TYPES_UNDER_TEST = [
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

    it('returns non-empty filter and select arrays for every entity type', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const catalog = getFieldCatalog();

      for (const entityType of ENTITY_TYPES_UNDER_TEST) {
        const entry = catalog[entityType];
        expect(entry, `${entityType} missing from catalog`).toBeDefined();
        expect(entry.filter.length, `${entityType}.filter is empty`).toBeGreaterThan(0);
        expect(entry.select.length, `${entityType}.select is empty`).toBeGreaterThan(0);
      }
    });

    it('catalog works.filter contains expected common fields', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const { filter } = getFieldCatalog().works;
      expect(filter).toContain('publication_year');
      expect(filter).toContain('is_oa');
      expect(filter).toContain('awards.funder_id');
    });

    /**
     * Fields OpenAlex accepts that the catalog had drifted away from. Regenerating recovers
     * them; asserting them here makes a future regression a test failure rather than a silent
     * gap in what `openalex_describe_fields` advertises.
     */
    it('carries the text.search filter on every non-works entity type (gh #56)', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const catalog = getFieldCatalog();
      for (const entityType of ENTITY_TYPES_UNDER_TEST.filter((t) => t !== 'works')) {
        expect(catalog[entityType].filter, `${entityType} is missing text.search`).toContain(
          'text.search',
        );
      }
    });

    it('carries the recovered authors and sources fields (gh #56)', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const catalog = getFieldCatalog();
      expect(catalog.authors.filter).toContain('last_known_authorships.institutions.lineage');
      expect(catalog.sources.filter).toContain('is_preprint_repository');
      expect(catalog.sources.select).toContain('is_preprint_repository');
    });

    it('carries the fields the 2026-10-18 regeneration recovered (gh #104)', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const catalog = getFieldCatalog();
      expect(catalog.works.filter).toEqual(
        expect.arrayContaining([
          'funders.country_code',
          'primary_location.source.listed_in',
          'study_designs.id',
          'title_abstract_keywords.search',
        ]),
      );
      expect(catalog.works.select).toEqual(
        expect.arrayContaining(['rerank_score', 'study_designs']),
      );
      expect(catalog.sources.filter).toEqual(
        expect.arrayContaining(['host_organization.country_code', 'listed_in']),
      );
      expect(catalog.sources.select).toEqual(expect.arrayContaining(['apc_usd_by_year']));
      expect(catalog.institutions.filter).toEqual(expect.arrayContaining(['geo.city']));
      expect(catalog.keywords.filter).toEqual(expect.arrayContaining(['topics.id']));
    });

    it('carries the awards field lists (gh #125)', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const { awards } = getFieldCatalog();
      expect(awards.filter).toEqual(
        expect.arrayContaining([
          'funder.id',
          'funder_award_id',
          'id',
          'primary_topic.id',
          'research_scope.is_research',
          'start_year',
        ]),
      );
      expect(awards.filter).not.toContain('openalex');
    });

    /**
     * The 2026-12-05 regeneration: the part-of links and pulled-work fields OpenAlex added, and
     * none of the names it lists but refuses — the retired works `volume` select field, and the
     * filter keys it answers "can't be used as a filter". (gh #152)
     */
    it('carries the fields the 2026-12-05 regeneration recovered, and none OpenAlex refuses (gh #152)', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const catalog = getFieldCatalog();
      expect(catalog.works.filter).toEqual(
        expect.arrayContaining([
          'has_parent_work',
          'is_pulled',
          'parent_works.id',
          'pull_notice_works.id',
          'ids.arxiv',
          'lineage',
        ]),
      );
      expect(catalog.works.select).toEqual(
        expect.arrayContaining(['is_pulled', 'parent_works', 'pull_notice_works', 'lineage']),
      );
      expect(catalog.authors.filter).toEqual(expect.arrayContaining(['is_claimed', 'type']));
      expect(catalog.sources.filter).toContain('is_suspected_hijacked');
      expect(catalog.funders.select).toEqual(
        expect.arrayContaining(['awards_api_url', 'works_api_url']),
      );
      expect(catalog.awards.select).toEqual(
        expect.arrayContaining(['keywords', 'sustainable_development_goals']),
      );

      expect(catalog.works.select).not.toContain('volume');
      for (const [entityType, refused] of [
        ['works', ['type_crossref', 'volume.id']],
        ['authors', ['scopus']],
        ['sources', ['is_in_jstage']],
        ['institutions', ['concept.id', 'concepts.id', 'x_concepts.id']],
      ] as const) {
        for (const field of refused) {
          expect(catalog[entityType].filter, `${entityType} lists ${field}`).not.toContain(field);
        }
      }
    });

    /**
     * Every field a bare lookup requests must be one OpenAlex accepts as a select field: a default
     * the catalog does not list would fail every call that names no `select`. (gh #152)
     */
    it.each(ENTITY_TYPES_UNDER_TEST)(
      'lists every %s DEFAULT_SELECT field among the catalog select fields (gh #152)',
      async (entityType) => {
        const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
        const { select } = getFieldCatalog()[entityType];
        for (const field of DEFAULT_SELECT[entityType]) {
          expect(select, `${entityType} DEFAULT_SELECT names ${field}`).toContain(field);
        }
      },
    );

    it('lists the select fields the pulled-work and institution-status defaults name (gh #152)', async () => {
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const catalog = getFieldCatalog();
      expect(catalog.works.select).toEqual(
        expect.arrayContaining(['is_pulled', 'pull_notice_works']),
      );
      expect(catalog.institutions.select).toContain('status');
    });

    it('widens a dotted select under a field the regeneration added to that field (gh #152)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        jsonResponse({ id: 'https://openalex.org/W1', display_name: 'T', parent_works: [] }),
      );
      const service = await getService();

      await service.search(
        {
          entityType: 'works',
          id: 'W1',
          select: ['parent_works.id', 'pull_notice_works.link_type'],
        },
        createMockContext(),
      );

      expect(lastFetchUrl().pathname).toBe('/works/W1');
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,parent_works,pull_notice_works',
      );
    });

    it('suggests a recovered field for a near-miss upstream rejects (gh #104)', async () => {
      const message = `study_design is not a valid select field. Valid fields: ${'apc_list, '.repeat(60)}id`;
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ error: 'Invalid query parameters error.', message }), {
          status: 400,
        }),
      );
      const { initOpenAlexService, getOpenAlexService } = await import(
        '@/services/openalex/openalex-service.js'
      );
      initOpenAlexService();

      const err = (await getOpenAlexService()
        .search({ entityType: 'works', select: ['study_design'] }, createMockContext())
        .catch((e) => e)) as { message: string };

      expect(err.message).toMatch(/Did you mean: study_designs\b/);
    });

    /**
     * `author_list` is derived by this server, so no upstream valid-field list names it and the
     * generator's JSON never will; the catalog adds it in code. (gh #102)
     */
    it('lists the derived author_list in works select only, beside the generated fields (gh #102)', async () => {
      const { default: generated } = await import('@/services/openalex/field-catalog.json');
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const catalog = getFieldCatalog();

      expect(generated.works.select).not.toContain('author_list');
      expect(catalog.works.select).toEqual([...generated.works.select, 'author_list']);
      expect(catalog.works.filter).toEqual(generated.works.filter);
      for (const entityType of ENTITY_TYPES_UNDER_TEST.filter((t) => t !== 'works')) {
        expect(catalog[entityType]).toEqual(generated[entityType]);
      }
    });
  });

  // --- ID normalization (tested through search with id param) ---

  describe('normalizeId', () => {
    async function searchById(id: string): Promise<URL> {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search({ entityType: 'works', id }, createMockContext());
      return lastFetchUrl();
    }

    it('passes through OpenAlex IDs', async () => {
      const url = await searchById('W2741809807');
      expect(url.pathname).toBe('/works/W2741809807');
    });

    it('strips OpenAlex URL prefix', async () => {
      const url = await searchById('https://openalex.org/W2741809807');
      expect(url.pathname).toBe('/works/W2741809807');
    });

    it('normalizes DOI strings', async () => {
      const url = await searchById('10.1038/nature12373');
      expect(url.pathname).toBe('/works/doi:10.1038/nature12373');
    });

    it('normalizes DOI URLs', async () => {
      const url = await searchById('https://doi.org/10.1038/nature12373');
      expect(url.pathname).toBe('/works/doi:10.1038/nature12373');
    });

    it('normalizes ORCID', async () => {
      const url = await searchById('0000-0002-1825-0097');
      expect(url.pathname).toBe('/works/orcid:0000-0002-1825-0097');
    });

    it('normalizes ROR URL', async () => {
      const url = await searchById('https://ror.org/00hx57361');
      expect(url.pathname).toBe('/works/ror:https://ror.org/00hx57361');
    });

    it('normalizes ISSN', async () => {
      const url = await searchById('0028-0836');
      expect(url.pathname).toBe('/works/issn:0028-0836');
    });

    it('normalizes PMCID', async () => {
      const url = await searchById('PMC1234567');
      expect(url.pathname).toBe('/works/pmcid:PMC1234567');
    });

    it('normalizes PMID (pure numeric)', async () => {
      const url = await searchById('12345678');
      expect(url.pathname).toBe('/works/pmid:12345678');
    });

    it('normalizes an ORCID URL (gh #50)', async () => {
      const url = await searchById('https://orcid.org/0000-0001-9487-6983');
      expect(url.pathname).toBe('/works/orcid:https://orcid.org/0000-0001-9487-6983');
    });

    it('normalizes a bare ROR (gh #50)', async () => {
      const url = await searchById('013meh722');
      expect(url.pathname).toBe('/works/ror:013meh722');
    });

    /**
     * Bare RORs and PMIDs overlap at nine characters, and all-digit RORs are ordinary —
     * Baylor is `005781934`. The leading zero settles it: PMIDs are assigned sequentially
     * and never carry one, so nothing matching the ROR shape is a reachable PMID.
     */
    it('routes an all-digit ROR to ror, not the overlapping PMID shape (gh #62)', async () => {
      const url = await searchById('005781934');
      expect(url.pathname).toBe('/works/ror:005781934');
    });

    it('reads a bare ROR in upper case, which OpenAlex answers as it does lower case (gh #185)', async () => {
      const url = await searchById('00F54P054');
      expect(url.pathname).toBe('/works/ror:00F54P054');
    });

    it('keeps a PMID on the PMID branch — no leading zero', async () => {
      const url = await searchById('23903748');
      expect(url.pathname).toBe('/works/pmid:23903748');
    });

    /**
     * OpenAlex's bare external-ID schemes are case-sensitive: `/works/PMID:21491125` answers
     * 404 while `/works/pmid:21491125` resolves. Only the scheme segment is folded — the value
     * belongs to the caller and is forwarded byte-for-byte.
     */
    it.each([
      ['PMID:21491125', '/works/pmid:21491125'],
      ['DOI:10.1136/bmj.f5137', '/works/doi:10.1136/bmj.f5137'],
      ['ORCID:0000-0002-1825-0097', '/works/orcid:0000-0002-1825-0097'],
      ['ISSN:0028-0836', '/works/issn:0028-0836'],
      ['ROR:013meh722', '/works/ror:013meh722'],
      ['PMCID:PMC1234567', '/works/pmcid:PMC1234567'],
      ['Pmid:21491125', '/works/pmid:21491125'],
      ['dOi:10.1038/nature12373', '/works/doi:10.1038/nature12373'],
    ])('lowercases the recognized scheme prefix of %s (gh #66)', async (id, expected) => {
      const url = await searchById(id);
      expect(url.pathname).toBe(expected);
    });

    it.each([
      ['an uppercase DOI value', 'DOI:10.1136/BMJ.F5137', '/works/doi:10.1136/BMJ.F5137'],
      ['an ORCID check digit', 'ORCID:0000-0002-1825-009X', '/works/orcid:0000-0002-1825-009X'],
      ['a ROR URL value', 'ROR:https://ror.org/00HX57361', '/works/ror:https://ror.org/00HX57361'],
      ['a PMCID value', 'PMCID:PMC1234567', '/works/pmcid:PMC1234567'],
    ])(
      'leaves the value untouched when folding the scheme — %s (gh #66)',
      async (_label, id, expected) => {
        const url = await searchById(id);
        expect(url.pathname).toBe(expected);
      },
    );

    it.each([
      ['an unknown scheme', 'FOO:Bar', '/works/FOO:Bar'],
      ['a colon-less uppercase token', 'PMID', '/works/PMID'],
    ])('passes %s through unchanged (gh #66)', async (_label, id, expected) => {
      const url = await searchById(id);
      expect(url.pathname).toBe(expected);
    });

    it.each([
      ['https://pubmed.ncbi.nlm.nih.gov/21491125', '/works/pmid:21491125'],
      ['https://pubmed.ncbi.nlm.nih.gov/21491125/', '/works/pmid:21491125'],
      ['https://www.pubmed.ncbi.nlm.nih.gov/21491125', '/works/pmid:21491125'],
      ['http://pubmed.ncbi.nlm.nih.gov/21491125', '/works/pmid:21491125'],
    ])('resolves the PubMed URL %s to the bare PMID form (gh #66)', async (id, expected) => {
      const url = await searchById(id);
      expect(url.pathname).toBe(expected);
    });

    it('leaves a non-numeric PubMed URL path to the pass-through branch (gh #66)', async () => {
      const url = await searchById('https://pubmed.ncbi.nlm.nih.gov/advanced');
      expect(url.pathname).toBe('/works/https://pubmed.ncbi.nlm.nih.gov/advanced');
    });

    it.each([
      ['https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/', '/works/pmcid:PMC3084216'],
      ['https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216', '/works/pmcid:PMC3084216'],
      ['https://www.pmc.ncbi.nlm.nih.gov/articles/PMC3084216/', '/works/pmcid:PMC3084216'],
      ['http://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/', '/works/pmcid:PMC3084216'],
      ['https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216/', '/works/pmcid:PMC3084216'],
      ['https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216', '/works/pmcid:PMC3084216'],
      ['https://ncbi.nlm.nih.gov/pmc/articles/PMC3084216/', '/works/pmcid:PMC3084216'],
      ['http://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216/', '/works/pmcid:PMC3084216'],
    ])(
      'resolves the PubMed Central URL %s to the bare PMCID form (gh #67)',
      async (id, expected) => {
        const url = await searchById(id);
        expect(url.pathname).toBe(expected);
      },
    );

    it('leaves a non-article PubMed Central URL path to the pass-through branch (gh #67)', async () => {
      const url = await searchById('https://pmc.ncbi.nlm.nih.gov/about/copyright/');
      expect(url.pathname).toBe('/works/https://pmc.ncbi.nlm.nih.gov/about/copyright/');
    });

    /**
     * One case per scheme, host, `www.`, and case variant reaches the path its canonical URL does;
     * the full table of spellings is `identifier-url.test.ts`. (gh #172)
     */
    it.each([
      ['http://doi.org/10.1038/nature12373', '/works/doi:10.1038/nature12373'],
      ['https://dx.doi.org/10.1038/nature12373', '/works/doi:10.1038/nature12373'],
      ['HTTPS://DOI.ORG/10.1038/nature12373', '/works/doi:10.1038/nature12373'],
      ['www.doi.org/10.1038/nature12373', '/works/doi:10.1038/nature12373'],
      ['  http://doi.org/10.1038/nature12373\n', '/works/doi:10.1038/nature12373'],
      ['http://doi.org/10.1136/BMJ.F5137', '/works/doi:10.1136/BMJ.F5137'],
      ['http://doi.org/10.1038%2Fnature12373', '/works/doi:10.1038%2Fnature12373'],
      ['http://doi.org/10.1038/nature12373?a=b#c/', '/works/doi:10.1038/nature12373%3Fa=b%23c/'],
      [
        'http://orcid.org/0000-0002-1825-0097',
        '/works/orcid:https://orcid.org/0000-0002-1825-0097',
      ],
      [
        'HTTPS://WWW.ORCID.ORG/0000-0002-1825-0097/',
        '/works/orcid:https://orcid.org/0000-0002-1825-0097',
      ],
      ['http://ror.org/021nxhr62', '/works/ror:https://ror.org/021nxhr62'],
      ['HTTPS://ROR.ORG/021nxhr62', '/works/ror:https://ror.org/021nxhr62'],
      ['https://ror.org/021nxhr62/', '/works/ror:https://ror.org/021nxhr62'],
      ['https://ror.org/021nxhr62?a=b#c', '/works/ror:https://ror.org/021nxhr62'],
      ['https://pubmed.ncbi.nlm.nih.gov/21491125/#abstract', '/works/pmid:21491125'],
      ['https://pubmed.ncbi.nlm.nih.gov/21491125/?from_pos=1', '/works/pmid:21491125'],
      ['https://www.ncbi.nlm.nih.gov/pubmed/21491125', '/works/pmid:21491125'],
      [
        'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/?report=reader',
        '/works/pmcid:PMC1234567',
      ],
      ['https://www.ncbi.nlm.nih.gov/pmc/articles/1234567', '/works/pmcid:PMC1234567'],
    ])('reads the identifier URL %j as %s (gh #172)', async (id, expected) => {
      expect((await searchById(id)).pathname).toBe(expected);
    });

    /**
     * OpenAlex's record pages put the entity type in the path (`/works/W…`), and its API URLs,
     * `http://` links, and scheme-less copies carry a different host or scheme. Each names
     * exactly one ID, so each reaches the by-ID path as that bare ID. (gh #99)
     */
    it.each([
      'https://openalex.org/works/W2741809807',
      'https://api.openalex.org/works/W2741809807',
      'https://api.openalex.org/W2741809807',
      'http://openalex.org/W2741809807',
      'http://api.openalex.org/works/W2741809807',
      'https://www.openalex.org/works/W2741809807',
      'openalex.org/works/W2741809807',
      'api.openalex.org/W2741809807',
      'https://openalex.org/W2741809807/',
      'https://openalex.org/works/W2741809807/',
      'https://api.openalex.org/works/W2741809807?select=id',
      'https://openalex.org/works/W2741809807#cited-by',
      'HTTPS://OPENALEX.ORG/WORKS/W2741809807',
      'https://openalex.org/works/w2741809807',
      '  https://openalex.org/works/W2741809807\n',
    ])('resolves the OpenAlex URL %j to the bare ID (gh #99)', async (id) => {
      expect((await searchById(id)).pathname).toBe('/works/W2741809807');
    });

    it.each([
      ['a look-alike host', 'https://notopenalex.org/works/W2741809807'],
      ['a host that only starts with openalex.org', 'https://openalex.org.example/W2741809807'],
      ['a scheme-less look-alike host', 'openalex.org.example/W2741809807'],
      ['a path segment that is not an entity type', 'https://openalex.org/fields/17'],
      ['an extra path segment', 'https://openalex.org/works/W2741809807/cites'],
      ['an entity-type path with no ID', 'https://api.openalex.org/works'],
      ['a port', 'https://openalex.org:8443/W2741809807'],
      ['another scheme', 'ftp://openalex.org/W2741809807'],
    ])('passes %s through unchanged (gh #99)', async (_label, id) => {
      expect((await searchById(id)).pathname).toBe(`/works/${id}`);
    });

    it.each([
      [
        'https://openalex.org/works/W27418\n09807',
        '/works/https://openalex.org/works/W27418%0A09807',
      ],
      ['openalex.org/W27 41809807', '/works/openalex.org/W27%2041809807'],
    ])(
      'does not read the URL %j, with whitespace inside it, as an OpenAlex ID (gh #99)',
      async (id, path) => {
        // The URL parser drops tabs and line breaks, which would quietly join the halves. The
        // value passes through as written, its whitespace percent-encoded inside the path.
        expect((await searchById(id)).pathname).toBe(path);
      },
    );
  });

  // --- PMCID lookups (gh #67) ---

  /**
   * OpenAlex indexes PMCIDs: `/works/pmcid:PMC1234567` answers with W1988822451, whose
   * `ids.pmcid` holds the PubMed Central URL. Every PMCID form reaches that one path and returns
   * the work, identifiers byte-identical; only that path answers, so any other request fails.
   */
  describe('PMCID lookups (gh #67)', () => {
    const WORK = {
      id: 'https://openalex.org/W1988822451',
      display_name:
        'Intravenous Contrast Medium Aggravates the Impairment of Pancreatic Microcirculation in Necrotizing Pancreatitis in the Rat',
      publication_year: 1995,
      ids: {
        openalex: 'https://openalex.org/W1988822451',
        doi: 'https://doi.org/10.1097/00000658-199503000-00007',
        pmid: 'https://pubmed.ncbi.nlm.nih.gov/7717779',
        pmcid: 'https://www.ncbi.nlm.nih.gov/pmc/articles/1234567',
      },
    };

    it.each([
      ['a bare PMCID', 'PMC1234567'],
      ['a PMC URL', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/'],
      ['a legacy PMC URL', 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567/'],
      ['an uppercase-scheme PMCID', 'PMCID:PMC1234567'],
    ])('returns the work %s identifies', async (_label, id) => {
      routeFetch({ '/works/pmcid:PMC1234567': () => jsonResponse(WORK) });
      const service = await getService();

      const result = await service.search({ entityType: 'works', id }, createMockContext());

      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [WORK],
      });
    });
  });

  // --- Keyword identifiers: slugs, not native IDs (gh #68) ---

  describe('keyword identifiers (gh #68)', () => {
    async function lookupKeyword(id: string): Promise<URL> {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'https://openalex.org/keywords/x', display_name: 'X' }), {
          status: 200,
        }),
      );
      const service = await getService();
      await service.search({ entityType: 'keywords', id }, createMockContext());
      return lastFetchUrl();
    }

    /**
     * The ID a keyword search returns is a URL carrying the `keywords/` path segment the
     * endpoint already supplies. Stripping the host alone builds `/keywords/keywords/<slug>`,
     * which 404s — so the returned ID could not be fed back into its own lookup.
     */
    it.each([
      ['the keyword URL a search returns', 'https://openalex.org/keywords/groundwater'],
      ['the same URL with a trailing slash', 'https://openalex.org/keywords/groundwater/'],
      ['the bare slug', 'groundwater'],
    ])('resolves %s to /keywords/groundwater', async (_label, id) => {
      expect((await lookupKeyword(id)).pathname).toBe('/keywords/groundwater');
    });

    it.each([
      'http://openalex.org/keywords/groundwater',
      'https://api.openalex.org/keywords/groundwater',
      'https://www.openalex.org/keywords/groundwater?x=1',
      'openalex.org/keywords/groundwater',
    ])('resolves the keyword URL %s to /keywords/groundwater (gh #99)', async (id) => {
      expect((await lookupKeyword(id)).pathname).toBe('/keywords/groundwater');
    });

    it('resolves a multi-word keyword slug', async () => {
      expect((await lookupKeyword('https://openalex.org/keywords/machine-learning')).pathname).toBe(
        '/keywords/machine-learning',
      );
    });

    it('does not read a slugless keyword path as a lookup', async () => {
      // No slug means no keyword to address — the path must not collapse to the list endpoint.
      expect((await lookupKeyword('https://openalex.org/keywords/')).pathname).not.toBe(
        '/keywords/',
      );
    });

    it('does not read a look-alike host as an OpenAlex keyword URL', async () => {
      expect((await lookupKeyword('https://notopenalex.org/keywords/groundwater')).pathname).toBe(
        '/keywords/https://notopenalex.org/keywords/groundwater',
      );
    });

    it('infers the keywords entity type from a keyword URL', async () => {
      const { inferIdentifier } = await import('@/services/openalex/openalex-service.js');
      expect(inferIdentifier('https://openalex.org/keywords/groundwater')).toEqual({
        entityTypes: ['keywords'],
        id: 'groundwater',
        scheme: 'openalex',
      });
    });

    it.each([
      ['http://openalex.org/keywords/groundwater'],
      ['https://api.openalex.org/keywords/groundwater'],
    ])('infers the keywords entity type from the keyword URL %s (gh #99)', async (query) => {
      const { inferIdentifier } = await import('@/services/openalex/openalex-service.js');
      expect(inferIdentifier(query)).toEqual({
        entityTypes: ['keywords'],
        id: 'groundwater',
        scheme: 'openalex',
      });
    });

    it.each([
      ['a slugless keyword path', 'https://openalex.org/keywords/'],
      ['a slugless keyword path without the slash', 'https://api.openalex.org/keywords'],
      ['a look-alike host', 'https://notopenalex.org/keywords/groundwater'],
      ['a bare slug, which is indistinguishable from a name', 'groundwater'],
    ])('leaves %s to name resolution', async (_label, query) => {
      const { inferIdentifier } = await import('@/services/openalex/openalex-service.js');
      expect(inferIdentifier(query)).toBeUndefined();
    });

    /**
     * The by-ID lookup and `openalex_resolve_name` have to land on the same record for the
     * ID a search hands back — that round trip is the whole point of the identifier.
     */
    it('resolves the keyword URL through resolveIdentifier to the same record', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'https://openalex.org/keywords/groundwater',
            display_name: 'Groundwater',
            works_count: 141298,
            cited_by_count: 2504216,
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const { inferIdentifier } = await import('@/services/openalex/openalex-service.js');
      const identifier = inferIdentifier('https://openalex.org/keywords/groundwater');
      expect(identifier).toBeDefined();

      const result = await service.resolveIdentifier(identifier!, createMockContext());

      expect(lastFetchUrl().pathname).toBe('/keywords/groundwater');
      expect(result.results).toEqual([
        {
          id: 'https://openalex.org/keywords/groundwater',
          display_name: 'Groundwater',
          entity_type: 'keyword',
          external_id: null,
          hint: null,
          works_count: 141298,
          cited_by_count: 2504216,
        },
      ]);
    });
  });

  // --- Identifier shape → entity type inference (gh #50) ---

  describe('inferIdentifier', () => {
    async function infer(query: string, requested?: AutocompleteEntityType) {
      const { inferIdentifier } = await import('@/services/openalex/openalex-service.js');
      return inferIdentifier(query, requested);
    }

    it.each([
      ['bare DOI', '10.1038/nature12373', 'works', 'doi'],
      ['DOI URL', 'https://doi.org/10.1038/nature12373', 'works', 'doi'],
      ['bare ORCID', '0000-0002-1825-0097', 'authors', 'orcid'],
      ['ORCID URL', 'https://orcid.org/0000-0001-9487-6983', 'authors', 'orcid'],
      ['ISSN', '0028-0836', 'sources', 'issn'],
      ['PMCID', 'PMC1234567', 'works', 'pmcid'],
      ['PMID', '23903748', 'works', 'pmid'],
      ['already-prefixed DOI', 'doi:10.1038/nature12373', 'works', 'doi'],
      ['uppercase-scheme PMID', 'PMID:21491125', 'works', 'pmid'],
      ['uppercase-scheme ORCID', 'ORCID:0000-0002-1825-0097', 'authors', 'orcid'],
      ['PubMed URL', 'https://pubmed.ncbi.nlm.nih.gov/21491125', 'works', 'pmid'],
      ['PMC URL', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/', 'works', 'pmcid'],
      ['legacy PMC URL', 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216/', 'works', 'pmcid'],
    ])('maps a %s to %s', async (_label, query, entityType, scheme) => {
      expect(await infer(query)).toEqual({
        entityTypes: [entityType],
        scheme,
        id: expect.stringContaining(':'),
      });
    });

    /**
     * A bare native ID is also the shape of a short name — keyword `p53`, `F1`, `S1` — so it is
     * marked as one a miss should search by name next. (gh #106)
     */
    it.each([
      ['W2159974629', 'works'],
      ['A5022021627', 'authors'],
      ['S137773608', 'sources'],
      ['I241749', 'institutions'],
      ['T10159', 'topics'],
      ['P4310320595', 'publishers'],
      ['F4320332161', 'funders'],
      ['G417894356', 'awards'],
    ])('derives %s → %s from the native ID letter', async (query, entityType) => {
      expect(await infer(query)).toEqual({
        entityTypes: [entityType],
        id: query,
        scheme: 'openalex',
        mayBeName: true,
      });
    });

    it.each(['P53', 'F1', 'S1', 'A1', 'T10159', 'W2741809807'])(
      'reads the bare native-ID shape %s as a keyword name under entity_type keywords (gh #106)',
      async (query) => {
        expect(await infer(query, 'keywords')).toBeUndefined();
      },
    );

    it('keeps an OpenAlex URL an identifier under entity_type keywords (gh #106)', async () => {
      // The URL names its record outright, so neither entity_type nor a name search applies.
      expect(await infer('https://openalex.org/P53', 'keywords')).toEqual({
        entityTypes: ['publishers'],
        id: 'P53',
        scheme: 'openalex',
      });
    });

    it('strips the OpenAlex URL form before reading the letter', async () => {
      expect(await infer('https://openalex.org/I241749')).toEqual({
        entityTypes: ['institutions'],
        id: 'I241749',
        scheme: 'openalex',
      });
    });

    /**
     * One ROR can address an institution, a funder, and a publisher record at once — NSF's
     * `021nxhr62` is all three — so with no `entity_type` (or one a ROR cannot name) every
     * type is looked up, institution first; one of the three narrows it to that type. (gh #98)
     */
    it.each([
      ['ROR URL', 'https://ror.org/021nxhr62', 'ror:https://ror.org/021nxhr62'],
      ['bare ROR', '021nxhr62', 'ror:021nxhr62'],
      ['all-digit bare ROR', '005781934', 'ror:005781934'],
      ['uppercase bare ROR', '00F54P054', 'ror:00F54P054'],
      ['uppercase-scheme ROR', 'ROR:013meh722', 'ror:013meh722'],
    ])('looks a %s up as all three organization types (gh #98)', async (_label, query, id) => {
      const all = ['institutions', 'funders', 'publishers'];
      expect(await infer(query)).toEqual({ entityTypes: all, id, scheme: 'ror' });
      expect(await infer(query, 'works')).toEqual({ entityTypes: all, id, scheme: 'ror' });
      expect(await infer(query, 'keywords')).toEqual({ entityTypes: all, id, scheme: 'ror' });
    });

    it.each(['institutions', 'funders', 'publishers'] as const)(
      'narrows a ROR to %s when entity_type names it (gh #98)',
      async (requested) => {
        expect(await infer('021nxhr62', requested)).toEqual({
          entityTypes: [requested],
          id: 'ror:021nxhr62',
          scheme: 'ror',
        });
      },
    );

    /**
     * Funders are keyed by Crossref Funder Registry DOIs (`10.13039/…`), so one reads as a funder
     * unless the caller asks for works — 3,147 works carry such a DOI by mis-attribution, and
     * `entity_type: "works"` keeps each of them reachable. (gh #98)
     */
    it.each([
      ['a bare funder DOI', '10.13039/100000001'],
      ['a doi:-prefixed funder DOI', 'doi:10.13039/100000001'],
      ['a doi.org funder DOI URL', 'https://doi.org/10.13039/100000001'],
    ])('reads %s as a funder unless works is asked for (gh #98)', async (_label, query) => {
      const funder = { entityTypes: ['funders'], id: 'doi:10.13039/100000001', scheme: 'doi' };
      expect(await infer(query)).toEqual(funder);
      expect(await infer(query, 'funders')).toEqual(funder);
      expect(await infer(query, 'authors')).toEqual(funder);
      expect(await infer(query, 'works')).toEqual({ ...funder, entityTypes: ['works'] });
    });

    it.each([
      ['an ordinary DOI', '10.1038/nature12373', 'works'],
      ['an ORCID', '0000-0002-1825-0097', 'authors'],
      ['an ISSN', '0028-0836', 'sources'],
      ['a native ID', 'W2159974629', 'works'],
    ])(
      'keeps %s on its own entity type whatever entity_type asks for (gh #98)',
      async (_label, query, own) => {
        for (const requested of ['funders', 'institutions', 'publishers', undefined] as const) {
          expect((await infer(query, requested))?.entityTypes).toEqual([own]);
        }
      },
    );

    it.each([
      ['https://openalex.org/works/W2741809807', 'works', 'W2741809807'],
      ['https://api.openalex.org/works/W2741809807', 'works', 'W2741809807'],
      ['https://api.openalex.org/W2741809807', 'works', 'W2741809807'],
      ['http://openalex.org/W2741809807', 'works', 'W2741809807'],
      ['openalex.org/works/W2741809807', 'works', 'W2741809807'],
      ['https://openalex.org/W2741809807/', 'works', 'W2741809807'],
      ['https://api.openalex.org/works/W2741809807?select=id', 'works', 'W2741809807'],
      ['https://openalex.org/works/w2741809807', 'works', 'W2741809807'],
      ['https://openalex.org/authors/A5023888391', 'authors', 'A5023888391'],
      ['https://openalex.org/funders/F4320306076', 'funders', 'F4320306076'],
    ])('reads the OpenAlex URL %s as a %s ID (gh #99)', async (query, entityType, id) => {
      expect(await infer(query)).toEqual({ entityTypes: [entityType], id, scheme: 'openalex' });
    });

    it.each([['an OpenAlex path that is not an entity type', 'https://openalex.org/fields/17']])(
      'leaves %s to name resolution (gh #99)',
      async (_label, query) => {
        expect(await infer(query)).toBeUndefined();
      },
    );

    it.each([
      ['a plain name', 'Albert Einstein'],
      ['a name with a colon', 'Nature: a weekly journal'],
      ['a short numeric string', '1234'],
      ['an empty-ish query', '   '],
      // Prefixes that lower-case to an Object.prototype member — a scheme lookup that read
      // inherited members routed these to the by-ID path with a function, or the prototype
      // object itself, as the entity type. (gh #93)
      ['a constructor: prefix', 'Constructor: a theory'],
      ['an upper-case CONSTRUCTOR: prefix', 'CONSTRUCTOR:x'],
      ['a __proto__: prefix', '__proto__: prototypes in practice'],
      ['an upper-case __PROTO__: prefix', '__PROTO__:x'],
    ])('leaves %s to autocomplete', async (_label, query) => {
      expect(await infer(query)).toBeUndefined();
    });

    it('leaves camel-case prototype-member prefixes to autocomplete (gh #93)', async () => {
      // Characterization: the scheme is lower-cased before the table lookup, so `toString` and
      // `hasOwnProperty` read as `tostring` / `hasownproperty` and never named a member.
      expect(await infer('toString: a history of string conversion')).toBeUndefined();
      expect(await infer('hasOwnProperty: ownership in law')).toBeUndefined();
    });

    it('stamps the folded scheme onto the id it hands the by-ID lookup (gh #66)', async () => {
      expect(await infer('PMID:21491125')).toEqual({
        entityTypes: ['works'],
        id: 'pmid:21491125',
        scheme: 'pmid',
      });
    });

    it('reads a bare PubMed URL as a PMID instead of falling through (gh #66)', async () => {
      expect(await infer('https://pubmed.ncbi.nlm.nih.gov/21491125')).toEqual({
        entityTypes: ['works'],
        id: 'pmid:21491125',
        scheme: 'pmid',
      });
    });

    /**
     * Each URL spelling is the identifier its canonical `https://` URL is, entity types and the
     * Funder Registry branch included; before, these fell through to a name search. (gh #172)
     */
    it.each([
      ['http://doi.org/10.1038/nature12373', ['works'], 'doi', 'doi:10.1038/nature12373'],
      ['http://doi.org/10.13039/100000001', ['funders'], 'doi', 'doi:10.13039/100000001'],
      ['https://dx.doi.org/10.13039/100000001', ['funders'], 'doi', 'doi:10.13039/100000001'],
      [
        'http://orcid.org/0000-0002-1825-0097',
        ['authors'],
        'orcid',
        'orcid:https://orcid.org/0000-0002-1825-0097',
      ],
      [
        'HTTPS://ROR.ORG/021nxhr62',
        ['institutions', 'funders', 'publishers'],
        'ror',
        'ror:https://ror.org/021nxhr62',
      ],
      [
        'https://dx.doi.org/10.48550/arXiv.1706.03762v7',
        ['works'],
        'arxiv',
        'doi:10.48550/arXiv.1706.03762',
      ],
      ['https://www.ncbi.nlm.nih.gov/pubmed/21491125', ['works'], 'pmid', 'pmid:21491125'],
      [
        'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/?report=reader',
        ['works'],
        'pmcid',
        'pmcid:PMC1234567',
      ],
    ])(
      'reads %s as its canonical URL is read (gh #172)',
      async (query, entityTypes, scheme, id) => {
        expect(await infer(query)).toEqual({ entityTypes, id, scheme });
      },
    );

    it.each([
      'http://doi.org.example/10.1038/nature12373',
      'https://notror.org/021nxhr62',
      'http://orcid.org@example.com/0000-0002-1825-0097',
      'ror.org',
      'https://www.ncbi.nlm.nih.gov/gene/7157',
    ])('leaves %s to name resolution (gh #172)', async (query) => {
      expect(await infer(query)).toBeUndefined();
    });

    it.each([
      ['C71924100', 'the deprecated Concepts entity'],
      ['K12345', 'a shape OpenAlex never emits — keyword IDs are slugs (gh #68)'],
    ])('does not route %s — %s', async (query) => {
      // No endpoint answers these, so routing them would turn a name search into a 404.
      expect(await infer(query)).toBeUndefined();
    });
  });

  // --- Deterministic identifier resolution (gh #50) ---

  describe('resolveIdentifier', () => {
    async function resolve(entityType: string, id: string, body: unknown, status = 200) {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(status === 200 ? JSON.stringify(body) : '<!doctype html><title>404</title>', {
          status,
          headers: { 'Content-Type': status === 200 ? 'application/json' : 'text/html' },
        }),
      );
      const service = await getService();
      return service.resolveIdentifier(
        { entityTypes: [entityType as 'works'], id, scheme: 'doi' },
        createMockContext(),
      );
    }

    it('shapes an author record like an autocomplete match', async () => {
      const result = await resolve('authors', 'orcid:0000-0001-9487-6983', {
        id: 'https://openalex.org/A5022021627',
        display_name: 'B. F. Schutz',
        orcid: 'https://orcid.org/0000-0001-9487-6983',
        works_count: 680,
        cited_by_count: 114591,
        last_known_institutions: [{ display_name: 'Leibniz University Hannover' }],
      });

      expect(result.results).toEqual([
        {
          id: 'https://openalex.org/A5022021627',
          display_name: 'B. F. Schutz',
          entity_type: 'author',
          external_id: 'https://orcid.org/0000-0001-9487-6983',
          works_count: 680,
          cited_by_count: 114591,
          hint: 'Leibniz University Hannover',
        },
      ]);
    });

    it('reports a work with no works of its own as null, matching autocomplete', async () => {
      const result = await resolve('works', 'doi:10.1038/nature12373', {
        id: 'https://openalex.org/W2159974629',
        display_name: 'A paper',
        doi: 'https://doi.org/10.1038/nature12373',
        cited_by_count: 12,
        publication_year: 2013,
      });

      expect(result.results[0]).toMatchObject({
        entity_type: 'work',
        works_count: null,
        hint: '2013',
      });
    });

    // Live flags of W3010930696 (retracted), W2165249494 (withdrawn), and W2119057053 (retracted
    // and still served). (gh #188)
    it.each([
      ['retracted and pulled', { is_retracted: true, is_pulled: true }, true],
      ['withdrawn, not retracted', { is_retracted: false, is_pulled: true }, true],
      ['retracted and not pulled', { is_retracted: true, is_pulled: false }, undefined],
      ['without the flag', {}, undefined],
      ['with a null flag', { is_pulled: null }, undefined],
    ])('marks a work %s only by is_pulled', async (_label, flags, marked) => {
      const result = await resolve('works', 'W3010930696', {
        id: 'https://openalex.org/W3010930696',
        display_name: 'A paper',
        cited_by_count: 12,
        ...flags,
      });

      expect(result.results[0]?.is_pulled).toBe(marked);
      expect('is_pulled' in (result.results[0] ?? {})).toBe(marked === true);
    });

    it('leaves external_id and hint null when the record carries neither', async () => {
      const result = await resolve('funders', 'F4320332161', {
        id: 'https://openalex.org/F4320332161',
        display_name: 'National Institutes of Health',
        works_count: 1770852,
        cited_by_count: 107411673,
        country_code: 'US',
      });

      expect(result.results[0]).toMatchObject({
        entity_type: 'funder',
        external_id: null,
        hint: null,
      });
    });

    it('preserves an untitled record rather than inventing a name', async () => {
      const result = await resolve('works', 'doi:10.1000/paratext', {
        id: 'https://openalex.org/W999',
        display_name: null,
        cited_by_count: 0,
      });

      expect(result.results[0]?.display_name).toBeNull();
    });

    it('returns no results on a 404 instead of throwing', async () => {
      // A mistyped identifier gets the same soft empty result a mistyped name already gets.
      const result = await resolve('works', 'doi:10.1038/nope', undefined, 404);
      expect(result.results).toEqual([]);
    });

    it('still throws on a non-404 upstream failure', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ error: 'nope' }), { status: 401 }),
      );
      const service = await getService();

      await expect(
        service.resolveIdentifier(
          { entityTypes: ['works'], id: 'doi:10.1038/x', scheme: 'doi' },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.Unauthorized });
    });

    /**
     * A ROR with no narrowing entity_type is looked up as an institution, a funder, and a
     * publisher at once — three unbilled singleton fetches — and every record found comes back,
     * institution first, whatever order the responses arrive in. (gh #98)
     */
    describe('ROR fan-out (gh #98)', () => {
      const ROR_TYPES = ['institutions', 'funders', 'publishers'] as const;
      const nsf = {
        institutions: { id: 'https://openalex.org/I1311060795', display_name: 'U.S. NSF' },
        funders: { id: 'https://openalex.org/F4320306076', display_name: 'NSF' },
        publishers: { id: 'https://openalex.org/P4365365866', display_name: 'NSF' },
      };

      /** Answer each type's `/…/ror:<ror>` path after `delayMs`, with its record or a 404. */
      function routeRor(
        ror: string,
        answers: Partial<Record<(typeof ROR_TYPES)[number], () => Response>>,
        delayMs: Partial<Record<(typeof ROR_TYPES)[number], number>> = {},
      ) {
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const url = new URL(String(input));
          const type = ROR_TYPES.find((t) => url.pathname === `/${t}/ror:${ror}`);
          if (url.hostname !== 'api.openalex.org' || type === undefined) {
            return Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
          }
          const answer = answers[type] ?? html404;
          return new Promise((resolve) => setTimeout(() => resolve(answer()), delayMs[type] ?? 0));
        });
      }

      async function resolveRor(ror: string, ctx = createMockContext()) {
        const service = await getService();
        return service.resolveIdentifier(
          { entityTypes: ROR_TYPES, id: `ror:${ror}`, scheme: 'ror' },
          ctx,
        );
      }

      it('returns every record found, institution first, in parallel', async () => {
        // The funder answers first and the institution last; the order stays I, F, P.
        let requestedWhenFunderAnswered = 0;
        routeRor(
          '021nxhr62',
          {
            institutions: () => jsonResponse(nsf.institutions),
            funders: () => {
              requestedWhenFunderAnswered = vi.mocked(globalThis.fetch).mock.calls.length;
              return jsonResponse(nsf.funders);
            },
            publishers: () => jsonResponse(nsf.publishers),
          },
          { institutions: 30, funders: 0, publishers: 15 },
        );

        const result = await resolveRor('021nxhr62');

        // All three lookups were in flight before the first answer; one at a time, the funder
        // lookup would answer after only the institution's and its own were sent.
        expect(requestedWhenFunderAnswered).toBe(3);
        expect(result.results.map((r) => [r.id, r.entity_type])).toEqual([
          ['https://openalex.org/I1311060795', 'institution'],
          ['https://openalex.org/F4320306076', 'funder'],
          ['https://openalex.org/P4365365866', 'publisher'],
        ]);
        expect(result.failedEntityTypes).toBeUndefined();
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      it('returns the one record a ROR holds when the other two 404', async () => {
        routeRor('04dzdm737', {
          institutions: () =>
            jsonResponse({ id: 'https://openalex.org/I1327191685', display_name: 'deCODE' }),
        });

        const result = await resolveRor('04dzdm737');

        expect(result.results.map((r) => r.id)).toEqual(['https://openalex.org/I1327191685']);
        expect(result.failedEntityTypes).toBeUndefined();
      });

      it('returns no results, without throwing, when all three 404', async () => {
        routeRor('0zzzzzz99', {});
        const result = await resolveRor('0zzzzzz99');
        expect(result).toEqual({ results: [] });
      });

      it('keeps the records that resolved when one lookup fails, and names the failed type', async () => {
        routeRor('021nxhr62', {
          institutions: () => jsonResponse(nsf.institutions),
          funders: () => jsonResponse({ error: 'Forbidden' }, 403),
          publishers: () => jsonResponse(nsf.publishers),
        });

        const result = await resolveRor('021nxhr62');

        expect(result.results.map((r) => r.entity_type)).toEqual(['institution', 'publisher']);
        expect(result.failedEntityTypes).toEqual(['funders']);
      });

      it('throws when a lookup fails and none returned a record', async () => {
        // An empty answer would claim no funder exists when the funder lookup never finished.
        routeRor('021nxhr62', { funders: () => jsonResponse({ error: 'Forbidden' }, 403) });

        await expect(resolveRor('021nxhr62')).rejects.toMatchObject({
          code: JsonRpcErrorCode.Forbidden,
        });
      });

      it('never reports a caller cancellation as a partial success', async () => {
        const controller = new AbortController();
        let hung = 0;
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          const url = new URL(String(input));
          if (url.hostname !== 'api.openalex.org') {
            return Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
          }
          if (url.pathname === '/institutions/ror:021nxhr62') {
            return Promise.resolve(jsonResponse(nsf.institutions));
          }
          // The funder and publisher lookups hang until the caller cancels, which it does once
          // both are in flight, so the institution's record is in hand when the abort lands.
          hung += 1;
          if (hung === 2) setTimeout(() => controller.abort(), 0);
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        });

        await expect(
          resolveRor('021nxhr62', createMockContext({ signal: controller.signal })),
        ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
        expect(hung).toBe(2);
      });
    });

    /**
     * A bare native-ID shape is also a short name (`P53` is a keyword), so a lookup that finds no
     * record runs the caller's name search next — once, on a miss only, inside one deadline that
     * starts with the lookup. (gh #106)
     */
    describe('name search after an ID miss (gh #106)', () => {
      const P53 = {
        entityTypes: ['publishers'],
        id: 'P53',
        scheme: 'openalex',
        mayBeName: true,
      } as const;
      const nameSearch = { query: 'P53', entityType: 'keywords' } as const;
      const p53Keyword = {
        id: 'https://openalex.org/keywords/p53',
        display_name: 'p53',
        entity_type: 'keyword',
        external_id: null,
        cited_by_count: 3606453,
        works_count: 116388,
        hint: null,
      };

      /** A fetch that never settles on its own — only an abort of its signal ends it. */
      function hang(init: RequestInit | undefined): Promise<Response> {
        return new Promise((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }

      it('runs no name search when the identifier resolves, so a real ID costs one request', async () => {
        routeFetch({
          '/publishers/P4310320595': () =>
            jsonResponse({ id: 'https://openalex.org/P4310320595', display_name: 'Elsevier' }),
        });
        const service = await getService();

        const result = await service.resolveIdentifier(
          { ...P53, id: 'P4310320595' },
          createMockContext(),
          nameSearch,
        );

        expect(result).toEqual({
          results: [expect.objectContaining({ id: 'https://openalex.org/P4310320595' })],
        });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it('returns the name matches after a miss, flagged as a name search', async () => {
        routeFetch({
          '/publishers/P53': html404,
          '/autocomplete/keywords': () =>
            jsonResponse({ meta: { count: 1 }, results: [p53Keyword] }),
        });
        const service = await getService();

        const result = await service.resolveIdentifier(P53, createMockContext(), nameSearch);

        expect(result).toEqual({ results: [p53Keyword], nameFallback: {} });
        expect(lastFetchUrl().searchParams.get('q')).toBe('P53');
      });

      it('keeps the plain miss when no name search is given', async () => {
        routeFetch({ '/publishers/P53': html404 });
        const service = await getService();

        const result = await service.resolveIdentifier(P53, createMockContext());

        expect(result).toEqual({ results: [] });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it('settles the slow lookup and its name search under one 45 s deadline', async () => {
        vi.useFakeTimers();
        let lookups = 0;
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          const url = new URL(String(input));
          if (url.hostname !== 'api.openalex.org') {
            return Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
          }
          // Two by-ID attempts time out before the third answers 404; the name search never answers.
          if (url.pathname === '/publishers/P53') {
            lookups += 1;
            return lookups < 3 ? hang(init) : Promise.resolve(html404());
          }
          if (url.pathname === '/autocomplete/keywords') return hang(init);
          return Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
        });
        const service = await getService();
        const startedAt = Date.now();

        let settledAt = 0;
        const pending = service
          .resolveIdentifier(P53, createMockContext(), nameSearch)
          .finally(() => {
            settledAt = Date.now();
          });
        const outcome = expect(pending).resolves.toEqual({
          results: [],
          nameFallback: { failedReason: 'upstream_timeout' },
        });
        await vi.runAllTimersAsync();

        await outcome;
        expect(lookups).toBe(3);
        expect(settledAt - startedAt).toBeLessThanOrEqual(45_000);
        // The ID phase alone took over 20 s, so the deadline — not the name search's own retry
        // budget, which outlasts what was left — is what ended the call.
        expect(settledAt - startedAt).toBeGreaterThan(40_000);
      });

      it('rethrows a caller cancellation during the name search instead of degrading it', async () => {
        const controller = new AbortController();
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          const url = new URL(String(input));
          if (url.hostname !== 'api.openalex.org') {
            return Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
          }
          if (url.pathname === '/publishers/P53') return Promise.resolve(html404());
          if (url.pathname === '/autocomplete/keywords') {
            setTimeout(() => controller.abort(), 0);
            return hang(init);
          }
          return Promise.reject(new Error(`unmocked fetch: ${url.pathname}`));
        });
        const service = await getService();

        await expect(
          service.resolveIdentifier(
            P53,
            createMockContext({ signal: controller.signal }),
            nameSearch,
          ),
        ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      });

      it.each([
        ['an outage', 503, { error: 'Service Unavailable' }, 'upstream_unavailable', 3],
        ['a burst throttle', 429, { error: 'Rate limit exceeded' }, 'rate_limited', 3],
        [
          'a query OpenAlex stopped as too slow',
          504,
          {
            error: 'Gateway timeout',
            message: 'Your query took longer than 9 seconds and was stopped before completing.',
            reason: 'query_timeout',
          },
          'upstream_timeout',
          1,
        ],
      ])(
        'discloses %s on the name search as a failed fallback, not an error',
        async (_label, status, body, failedReason, attempts) => {
          vi.useFakeTimers();
          routeFetch({
            '/publishers/P53': html404,
            '/autocomplete/keywords': () => jsonResponse(body, status),
          });
          const service = await getService();

          const outcome = expect(
            service.resolveIdentifier(P53, createMockContext(), nameSearch),
          ).resolves.toEqual({ results: [], nameFallback: { failedReason } });
          await vi.runAllTimersAsync();

          await outcome;
          // One lookup, then every attempt the failure allows at the name search.
          expect(globalThis.fetch).toHaveBeenCalledTimes(1 + attempts);
        },
      );

      it.each([
        [
          'a rejected filter',
          400,
          { error: 'Invalid query parameters error.', message: 'bogus is not a valid field.' },
          JsonRpcErrorCode.InvalidParams,
        ],
        [
          'a spent daily budget',
          429,
          { error: 'Rate limit exceeded', message: 'Insufficient budget. Resets at 21:31 UTC.' },
          JsonRpcErrorCode.RateLimited,
        ],
        // gh #114: a filter the caller's name search carries that OpenAlex serves only on a paid plan.
        [
          'a plan-gated filter',
          429,
          {
            error: 'Plan upgrade required',
            message:
              'The "from_created_date:2026-10-01" filter is part of daily sync, which comes with the Member+ and Partner plans. See https://help.openalex.org/access/sync/ for details.',
          },
          JsonRpcErrorCode.Forbidden,
        ],
      ])('fails the call on %s from the name search', async (_label, status, body, code) => {
        routeFetch({
          '/publishers/P53': html404,
          '/autocomplete/keywords': () => jsonResponse(body, status),
        });
        const service = await getService();

        await expect(
          service.resolveIdentifier(P53, createMockContext(), nameSearch),
        ).rejects.toMatchObject({ code });
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      });
    });
  });

  // --- A funder looked up by its Crossref Funder Registry DOI (gh #98) ---

  describe('funder DOI lookups (gh #98)', () => {
    const nsfFunder = {
      id: 'https://openalex.org/F4320306076',
      display_name: 'National Science Foundation',
    };

    /** The funder's own by-ID path, which OpenAlex does not bill, unlike an `ids.doi` filter. */
    it.each([
      '10.13039/100000001',
      'doi:10.13039/100000001',
      'DOI:10.13039/100000001',
      'https://doi.org/10.13039/100000001',
    ])('looks %s up by ID (gh #176)', async (id) => {
      routeFetch({ '/funders/doi:10.13039/100000001': () => jsonResponse(nsfFunder) });
      const service = await getService();

      const result = await service.search({ entityType: 'funders', id }, createMockContext());

      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      const url = lastFetchUrl();
      expect(url.pathname).toBe('/funders/doi:10.13039/100000001');
      expect(url.searchParams.has('filter')).toBe(false);
      expect(url.searchParams.get('select')).toBe(DEFAULT_SELECT.funders.join(','));
      expect(result).toEqual({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [nsfFunder],
      });
    });

    /**
     * A `|`, `+`, or comma is filter syntax only in a filter value. On the path it is a character of
     * the DOI, and OpenAlex answers each with HTTP 404, as it does any DOI no funder carries.
     */
    it.each([
      ['10.1038/nature12373', '/funders/doi:10.1038/nature12373'],
      ['10.1000/a|10.13039/100000001', '/funders/doi:10.1000/a|10.13039/100000001'],
      ['doi:10.13039/1+10.13039/2', '/funders/doi:10.13039/1+10.13039/2'],
      ['doi:10.13039/1,2', '/funders/doi:10.13039/1,2'],
    ])('fails %j, which no funder carries, as entity_not_found', async (id, path) => {
      routeFetch({ [path]: () => jsonResponse({ error: 'Not Found' }, 404) });
      const service = await getService();

      await expect(
        service.search({ entityType: 'funders', id }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'entity_not_found' },
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(lastFetchUrl().pathname).toBe(path);
    });

    it('settles a funder DOI lookup by the deadline it is given (gh #176)', async () => {
      routeFetch({ '/funders/doi:10.13039/100000001': () => jsonResponse(nsfFunder) });
      const service = await getService();

      await expect(
        service.search(
          { entityType: 'funders', id: '10.13039/100000001', deadlineMs: 0 },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ data: { reason: 'upstream_timeout' } });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['works', '10.13039/100000001', '/works/doi:10.13039/100000001'],
      ['funders', 'https://ror.org/021nxhr62', '/funders/ror:https://ror.org/021nxhr62'],
      ['funders', 'F4320306076', '/funders/F4320306076'],
    ])('keeps a %s lookup of %s on its by-ID path', async (entityType, id, path) => {
      routeFetch({ [path]: () => jsonResponse(nsfFunder) });
      const service = await getService();

      await service.search({ entityType: entityType as 'works', id }, createMockContext());

      expect(lastFetchUrl().pathname).toBe(path);
    });
  });

  // --- A by-ID `id` stays inside its own path segment (gh #109) ---

  describe('by-ID request URLs (gh #109)', () => {
    /** Send one by-ID lookup and return the URL it requested. */
    async function requestFor(entityType: EntityType, id: string): Promise<URL> {
      vi.mocked(globalThis.fetch).mockImplementation((input) => {
        const url = new URL(String(input));
        return url.hostname === 'api.openalex.org'
          ? Promise.resolve(jsonResponse({ id: 'https://openalex.org/W1', display_name: 'One' }))
          : Promise.reject(new Error(`unmocked fetch: ${url.href}`));
      });
      const service = await getService();
      await service.search({ entityType, id, select: ['id'] }, createMockContext());
      return lastFetchUrl();
    }

    /**
     * Characterization: every legitimate identifier shape is sent exactly as it was before the
     * path was confined — `/` stays a separator (DOIs carry it), and the characters a URL parse
     * already encodes (`<`, `>`, a space) are encoded the same way.
     */
    it.each([
      ['works', 'W2741809807', '/works/W2741809807'],
      ['works', 'w2741809807', '/works/w2741809807'],
      ['works', 'https://openalex.org/works/W2741809807', '/works/W2741809807'],
      ['works', 'https://api.openalex.org/W2741809807', '/works/W2741809807'],
      ['authors', 'https://openalex.org/authors/A5023888391', '/authors/A5023888391'],
      ['sources', 'V137773608', '/sources/V137773608'],
      ['funders', 'F4320306076', '/funders/F4320306076'],
      ['keywords', 'groundwater', '/keywords/groundwater'],
      ['keywords', 'https://openalex.org/keywords/machine-learning', '/keywords/machine-learning'],
      ['works', '10.1038/nature12373', '/works/doi:10.1038/nature12373'],
      ['works', 'https://doi.org/10.1038/nature12373', '/works/doi:10.1038/nature12373'],
      ['works', 'DOI:10.1136/BMJ.F5137', '/works/doi:10.1136/BMJ.F5137'],
      ['works', '10.1000/a/b/c', '/works/doi:10.1000/a/b/c'],
      [
        'works',
        '10.1002/(SICI)1097-4636(199706)35:4<439::AID-JBM4>3.0.CO;2-H',
        '/works/doi:10.1002/(SICI)1097-4636(199706)35:4%3C439::AID-JBM4%3E3.0.CO;2-H',
      ],
      ['works', '10.1000/100%25', '/works/doi:10.1000/100%25'],
      ['works', '10.1000/a b', '/works/doi:10.1000/a%20b'],
      ['authors', '0000-0002-1825-0097', '/authors/orcid:0000-0002-1825-0097'],
      [
        'authors',
        'https://orcid.org/0000-0002-1825-0097',
        '/authors/orcid:https://orcid.org/0000-0002-1825-0097',
      ],
      ['institutions', 'https://ror.org/021nxhr62', '/institutions/ror:https://ror.org/021nxhr62'],
      ['publishers', '021nxhr62', '/publishers/ror:021nxhr62'],
      ['sources', '0028-0836', '/sources/issn:0028-0836'],
      ['works', '23903748', '/works/pmid:23903748'],
      ['works', 'https://pubmed.ncbi.nlm.nih.gov/21491125', '/works/pmid:21491125'],
      ['works', 'PMC3084216', '/works/pmcid:PMC3084216'],
      ['works', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/', '/works/pmcid:PMC3084216'],
      ['works', 'X-Custom:AbC', '/works/X-Custom:AbC'],
    ])('requests %s %s at %s', async (entityType, id, path) => {
      const url = await requestFor(entityType as EntityType, id);
      expect(url.pathname).toBe(path);
      expect([...url.searchParams.keys()]).toEqual(['api_key', 'select']);
      expect(url.hash).toBe('');
    });

    /**
     * `?` and `#` are legal in a DOI — SICI DOIs end in a `#` check character — and reach
     * OpenAlex percent-encoded, which it decodes back into the ID, instead of starting a query
     * string or a fragment that drops the rest of the DOI.
     */
    it.each([
      [
        '10.1002/(sici)1097-461x(1997)64:6<735::aid-qua10>3.0.co;2-#',
        '/works/doi:10.1002/(sici)1097-461x(1997)64:6%3C735::aid-qua10%3E3.0.co;2-%23',
      ],
      ['10.1000/what?x=1', '/works/doi:10.1000/what%3Fx=1'],
      ['10.1000/a?b#c', '/works/doi:10.1000/a%3Fb%23c'],
    ])('keeps the ? and # of %s inside the ID', async (id, path) => {
      const url = await requestFor('works', id);
      expect(url.pathname).toBe(path);
      expect([...url.searchParams.keys()]).toEqual(['api_key', 'select']);
      expect(url.hash).toBe('');
    });

    it('fails a dot segment as id_dot_segment before any request', async () => {
      const service = await getService();
      await expect(
        service.search({ entityType: 'works', id: '../authors/A5023888391' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'id_dot_segment', id: '../authors/A5023888391', entityType: 'works' },
        message: expect.stringContaining('".."'),
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('fails every lookup of a ROR with a dot segment instead of answering for some', async () => {
      const service = await getService();
      await expect(
        service.resolveIdentifier(
          {
            entityTypes: ['institutions', 'funders', 'publishers'],
            id: 'ror:https://ror.org/../x',
            scheme: 'ror',
          },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ data: { reason: 'id_dot_segment' } });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  // --- A native ID's letter names its entity type (gh #99) ---

  describe('id_type_mismatch (gh #99)', () => {
    /**
     * A native ID's letter names the one entity type that holds it — no record of one type
     * carries another type's letter, and every cross-letter lookup 404s upstream — so a
     * mismatch is settled before any request, naming the type the ID belongs to.
     */
    it.each([
      ['authors', 'W2741809807', 'work', 'works'],
      ['authors', 'w2741809807', 'work', 'works'],
      ['works', 'https://openalex.org/authors/A5023888391', 'author', 'authors'],
      ['funders', 'I1311060795', 'institution', 'institutions'],
      ['institutions', 'F4320306076', 'funder', 'funders'],
      ['sources', 'P4310320990', 'publisher', 'publishers'],
      ['works', 'S137773608', 'source', 'sources'],
      ['works', 'T10159', 'topic', 'topics'],
      ['works', 'G417894356', 'award', 'awards'],
      ['funders', 'https://openalex.org/awards/G417894356', 'award', 'awards'],
      ['awards', 'W2741809807', 'work', 'works'],
      ['awards', 'F4320306076', 'funder', 'funders'],
    ])(
      'rejects entity_type %s with %s before any request',
      async (entityType, id, noun, ownType) => {
        routeFetch({});
        const service = await getService();
        const error = await service
          .search({ entityType: entityType as 'works', id }, createMockContext())
          .then(
            () => undefined,
            (e: unknown) => e,
          );

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'id_type_mismatch' },
        });
        const message = (error as Error).message;
        expect(message).toContain(`${noun} ID`);
        expect(message).toContain(`entity_type "${ownType}"`);
        expect(globalThis.fetch).not.toHaveBeenCalled();
      },
    );

    it('names a concept ID as a type this server does not serve', async () => {
      routeFetch({});
      const service = await getService();

      await expect(
        service.search({ entityType: 'topics', id: 'C71924100' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'id_type_mismatch' },
        message: expect.stringMatching(/C71924100 is an OpenAlex concept ID/),
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('quotes at most 200 characters of the id in the message, and the whole id in data', async () => {
      routeFetch({});
      const service = await getService();
      const id = `W${'1'.repeat(80_000)}`;

      const error = await service
        .search({ entityType: 'authors', id }, createMockContext())
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({ data: { reason: 'id_type_mismatch', id } });
      const { message } = error as Error;
      expect(message).toContain(`W${'1'.repeat(199)}… is an OpenAlex work ID`);
      expect(message.length).toBeLessThan(500);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    /**
     * Characterization — these resolve upstream and must keep doing so. Keyword slugs can look
     * like native IDs (`P53`, `F1`, `S1`, `A1` are all real keywords, matched case-insensitively),
     * and a legacy `V…` venue ID still resolves under `/sources/`.
     */
    it.each([
      ['keywords', 'P53', '/keywords/P53'],
      ['keywords', 'F1', '/keywords/F1'],
      ['keywords', 's1', '/keywords/s1'],
      ['keywords', 'A1', '/keywords/A1'],
      ['sources', 'V137773608', '/sources/V137773608'],
      ['authors', 'A5023888391', '/authors/A5023888391'],
      ['works', 'w2741809807', '/works/w2741809807'],
    ])('looks up %s %s without a mismatch', async (entityType, id, path) => {
      routeFetch({
        [path]: () => jsonResponse({ id: 'https://openalex.org/X1', display_name: 'X' }),
      });
      const service = await getService();

      const result = await service.search(
        { entityType: entityType as 'works', id },
        createMockContext(),
      );

      expect(result.results).toHaveLength(1);
      expect(lastFetchUrl().pathname).toBe(path);
    });

    it('leaves a missing ID of the right type on entity_not_found', async () => {
      routeFetch({ '/works/W99999999999': html404 });
      const service = await getService();

      await expect(
        service.search({ entityType: 'works', id: 'W99999999999' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'entity_not_found' },
      });
    });
  });

  // --- Awards entity type (gh #125) ---

  describe('awards (gh #125)', () => {
    const AWARD = {
      id: 'https://openalex.org/G417894356',
      display_name: 'CAREER: Groundwater flow',
      funder_award_id: '2234213',
      amount_usd: 749210,
      start_date: '2023-03-15',
      end_date: '2028-02-29',
    };

    it.each([
      ['a bare ID', 'G417894356', '/awards/G417894356'],
      ['a lowercase ID', 'g417894356', '/awards/g417894356'],
      ['the short URL', 'https://openalex.org/G417894356', '/awards/G417894356'],
      ['the record URL', 'https://openalex.org/awards/G417894356', '/awards/G417894356'],
      ['the API URL', 'https://api.openalex.org/awards/G417894356', '/awards/G417894356'],
    ])('looks an award up by %s with the default projection', async (_label, id, path) => {
      routeFetch({ [path]: () => jsonResponse(AWARD) });
      const service = await getService();

      const result = await service.search({ entityType: 'awards', id }, createMockContext());

      expect(result).toEqual({
        meta: { count: 1, per_page: 1, next_cursor: null },
        results: [AWARD],
      });
      expect(lastFetchUrl().pathname).toBe(path);
      expect(lastFetchUrl().searchParams.get('select')).toBe(DEFAULT_SELECT.awards.join(','));
    });

    it('projects neither the description nor the funded_outputs array by default', () => {
      expect(DEFAULT_SELECT.awards).not.toContain('description');
      expect(DEFAULT_SELECT.awards).not.toContain('funded_outputs');
      expect(DEFAULT_SELECT.awards).not.toContain('cited_by_count');
      expect(DEFAULT_SELECT.awards).toContain('funded_outputs_count');
    });

    function filterParam(): string {
      return lastFetchUrl().searchParams.get('filter') ?? '';
    }

    /**
     * Awards have no `openalex` filter (HTTP 400), and their `id` filter matches only the
     * `https://openalex.org/G…` URL: a bare `G…`, either case, returns `count: 0` with no error.
     */
    it.each([
      ['a bare ID', 'G417894356', 'id:https://openalex.org/G417894356'],
      ['a lowercase ID', 'g417894356', 'id:https://openalex.org/G417894356'],
      ['the short URL', 'https://openalex.org/G417894356', 'id:https://openalex.org/G417894356'],
      [
        'the record URL',
        'https://openalex.org/awards/G417894356',
        'id:https://openalex.org/G417894356',
      ],
      [
        'an OR of two IDs, one a URL, spaced around the pipe',
        'G417894356 | https://api.openalex.org/awards/g3618239412',
        'id:https://openalex.org/G417894356|https://openalex.org/G3618239412',
      ],
    ])(
      'sends an awards id filter given as %s under id, as the URL',
      async (_label, value, sent) => {
        const service = await getService();
        await service.search({ entityType: 'awards', filters: { id: value } }, createMockContext());
        expect(filterParam()).toBe(sent);
      },
    );

    it('leaves a non-ID awards id value as written', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'awards', filters: { id: 'https://openalex.org/fields/17' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('id:https://openalex.org/fields/17');
    });

    it('keeps the openalex rewrite for an award ID filtered on works', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { id: 'G417894356' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('openalex:G417894356');
    });

    it('sends the URL-form id filter on an awards group_by too', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        jsonResponse({ meta: { count: 1, groups_count: 1 }, group_by: [] }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'awards', groupBy: 'start_year', filters: { id: 'G417894356' } },
        createMockContext(),
      );
      expect(lastFetchUrl().pathname).toBe('/awards');
      expect(filterParam()).toBe('id:https://openalex.org/G417894356');
    });

    it.each([
      ['research_scope.is_research', false],
      ['has_parent_award', false],
      ['start_year', true],
      ['funder.id', true],
    ])('under order "key", groups awards by %s with cursor sent: %s', async (groupBy, cursor) => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        jsonResponse({ meta: { count: 0 }, group_by: [] }),
      );
      const service = await getService();
      await service.analyze({ entityType: 'awards', groupBy, order: 'key' }, createMockContext());
      expect(lastFetchUrl().searchParams.has('cursor')).toBe(cursor);
    });

    it('lists the eight autocomplete types, without awards', async () => {
      const { AUTOCOMPLETE_ENTITY_TYPES, ENTITY_TYPES } = await import(
        '@/services/openalex/types.js'
      );
      expect(AUTOCOMPLETE_ENTITY_TYPES).toEqual([
        'works',
        'authors',
        'sources',
        'institutions',
        'topics',
        'keywords',
        'publishers',
        'funders',
      ]);
      expect(ENTITY_TYPES).toEqual([...AUTOCOMPLETE_ENTITY_TYPES, 'awards']);
    });

    it('drops an award row from cross-entity autocomplete, as it drops other unmodelled types', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        jsonResponse({
          results: [
            { id: 'https://openalex.org/G1', display_name: 'Grant', entity_type: 'award' },
            { id: 'https://openalex.org/F1', display_name: 'Funder', entity_type: 'funder' },
          ],
        }),
      );
      const service = await getService();
      const { results } = await service.autocomplete({ query: 'grant' }, createMockContext());
      expect(results.map((r) => r.entity_type)).toEqual(['funder']);
    });
  });

  // --- Filter string building ---

  describe('buildFilterString', () => {
    it('builds comma-separated filter string', async () => {
      const service = await getService();
      await service.search(
        {
          entityType: 'works',
          filters: { cited_by_count: '>100', is_oa: 'true' },
        },
        createMockContext(),
      );

      const url = lastFetchUrl();
      const filter = url.searchParams.get('filter') ?? '';
      expect(filter).toContain('cited_by_count:>100');
      expect(filter).toContain('is_oa:true');
    });

    it('omits filter param when no filters provided', async () => {
      const service = await getService();
      await service.search({ entityType: 'works' }, createMockContext());
      expect(lastFetchUrl().searchParams.has('filter')).toBe(false);
    });

    // --- Comma-in-filter-value handling (gh #38) ---

    it('wraps a .search filter value containing a comma in double quotes (faithful phrase passthrough)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { 'title.search': 'deep, learning' } },
        createMockContext(),
      );
      const filter = lastFetchUrl().searchParams.get('filter') ?? '';
      expect(filter).toBe('title.search:"deep, learning"');
    });

    it('does not double-wrap a .search value already quoted', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { 'title.search': '"deep, learning"' } },
        createMockContext(),
      );
      const filter = lastFetchUrl().searchParams.get('filter') ?? '';
      expect(filter).toBe('title.search:"deep, learning"');
    });

    /**
     * Every free-text search filter takes a phrase, whatever follows `.search` — so a comma in one
     * is part of the phrase, sent double-quoted as a `.search` value is. OpenAlex answers
     * `title.search.exact:"cats, dogs"` with the works whose title holds that phrase. (gh #113)
     */
    it.each([
      'title.search.exact',
      'abstract.search.exact',
      'title_and_abstract.search.exact',
      'title_abstract_keywords.search',
      'title_abstract_keywords.search.exact',
      'raw_affiliation_strings.search.exact',
      'semantic.search',
    ])('wraps a %s value containing a comma in double quotes (gh #113)', async (key) => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { [key]: 'cats, dogs' } },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('filter')).toBe(`${key}:"cats, dogs"`);
    });

    it('does not double-wrap a quoted .search.exact value (gh #113)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { 'title.search.exact': '"cats, dogs"' } },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('filter')).toBe('title.search.exact:"cats, dogs"');
    });

    it.each(['title.searchable', 'research_area', 'search', 'title_search'])(
      'still refuses a comma in %s, which only resembles a search filter (gh #113)',
      async (key) => {
        const service = await getService();
        await expect(
          service.search({ entityType: 'works', filters: { [key]: 'a, b' } }, createMockContext()),
        ).rejects.toMatchObject({ data: { reason: 'comma_in_filter_value', filterKey: key } });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      },
    );

    it('throws comma_in_filter_value for a non-search filter with a comma, naming the field', async () => {
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'works', filters: { publication_year: '2020,2021' } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message: expect.stringContaining('publication_year'),
        data: { reason: 'comma_in_filter_value', filterKey: 'publication_year' },
      });
      // Pre-flight: fetch must not have been called.
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('passes comma-free filter values through unchanged', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { publication_year: '2020-2024' } },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('filter')).toBe('publication_year:2020-2024');
    });
  });

  /**
   * A value the clause sends double-quoted — a free-text search value or a whole-text field — is
   * matched as one phrase. OpenAlex ends that phrase at the next `"`, with no escape for one
   * inside, so a value carrying a `"` beyond its own outer pair would let the text after it parse
   * as further filter clauses. Such a value is refused before any request; the caller's own
   * wrapping pair is fine, and a value with no comma that the caller quoted goes out unchanged.
   */
  describe('quote_in_filter_value', () => {
    it.each([
      ['title.search.exact', 'cats", publication_year:1800, title.search:"dogs'],
      ['raw_affiliation_strings', 'Harvard", publication_year:1800, display_name:"x'],
      ['raw_affiliation_strings', 'one phrase" two'],
      ['display_name', '"a""b"'],
      ['geo.city', 'New "York'],
      // Quoting each `|` alternative separately leaves a `"` mid-value; the whole-value wrap is the
      // form that ORs two phrases. Both returned nothing upstream before; now they fail loudly.
      ['geo.city', '"New York"|"Boston"'],
      ['raw_affiliation_strings', '"A, B"|"C, D"'],
      // A caller's quote pair the server's own wrap encloses — a search value's pair set off by a
      // blank or behind a `!` — puts a `"` inside the phrase as sent.
      ['title.search', ' "cats, dogs"'],
      ['title.search', '"cats, dogs" '],
      ['title.search.exact', '!"cats, dogs"'],
    ])(
      'refuses a %s value carrying a stray double quote before any request',
      async (key, value) => {
        routeFetch({});
        const service = await getService();
        await expect(
          service.search({ entityType: 'works', filters: { [key]: value } }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining(`Filter ${JSON.stringify(key)}`),
          data: { reason: 'quote_in_filter_value', filterKey: key },
        });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['title.search', '"deep, learning"', 'title.search:"deep, learning"'],
      [
        'raw_affiliation_strings',
        '"University of California, Berkeley"',
        'raw_affiliation_strings:"University of California, Berkeley"',
      ],
      ['geo.city', '"New York"', 'geo.city:"New York"'],
      ['geo.city', '!"New York"', 'geo.city:!"New York"'],
    ])('sends a cleanly quoted %s value %j unchanged', async (key, value, filter) => {
      const service = await getService();
      await service.search({ entityType: 'works', filters: { [key]: value } }, createMockContext());
      expect(lastFetchUrl().searchParams.get('filter')).toBe(filter);
    });
  });

  /**
   * OpenAlex reads a `!` as negation only against the character after it. With a space between,
   * `type:! article` returns the articles (176,165,160, the same as `type:article`), and
   * `geo.city:"! Boston"` returns every institution. (live, 2026-12-14)
   */
  describe('a space after "!"', () => {
    it.each([
      ['type', '! article', '!article'],
      ['type', ' !  article', '!article'],
      ['type', '! article|book', '!article|book'],
      ['publication_year', '! 2020', '!2020'],
      ['authorships.author.id', '! A5023888391', '!A5023888391'],
      ['geo.city', '! Boston', '!Boston'],
      ['geo.city', '! New York', '"!New York"'],
      ['geo.city', '! "New York"', '!"New York"'],
      ['raw_affiliation_strings', '! Harvard, Boston', '"!Harvard, Boston"'],
      ['raw_affiliation_strings', '! "Harvard, Boston"', '!"Harvard, Boston"'],
      // Free-text search has its own syntax, and its value goes out as written.
      ['title.search', '! cancer', '! cancer'],
    ])('sends %s %j as the negation %s', async (key, value, sent) => {
      const service = await getService();
      await service.search({ entityType: 'works', filters: { [key]: value } }, createMockContext());
      expect(lastFetchUrl().searchParams.get('filter')).toBe(`${key}:${sent}`);
    });
  });

  // --- "+" reaches OpenAlex as AND (gh #107) ---

  /**
   * OpenAlex reads AND within a field only from a decoded space — a raw `+` in the query string.
   * `URLSearchParams` sends a `+` in a value as `%2B`, a literal plus that matches nothing. These
   * read the `filter=` pair exactly as the request put it on the wire, still percent-encoded,
   * because the decoded `searchParams.get('filter')` cannot tell a raw `+` from a space.
   */
  describe('"+" on the wire (gh #107)', () => {
    /** The `filter=` pair of the last request, as sent. */
    function sentFilter(): string | undefined {
      const call = vi.mocked(globalThis.fetch).mock.lastCall;
      if (!call) throw new Error('fetch was not called');
      return new URL(String(call[0])).search
        .slice(1)
        .split('&')
        .find((pair) => pair.startsWith('filter='));
    }

    const emptyList = () => jsonResponse({ meta: { count: 0, per_page: 25 }, results: [] });

    async function searchWith(filters: Record<string, string>): Promise<string | undefined> {
      routeFetch({ '/works': emptyList });
      const service = await getService();
      await service.search({ entityType: 'works', filters }, createMockContext());
      return sentFilter();
    }

    it.each([
      [
        'OR',
        { 'authorships.institutions.country_code': 'DE|US' },
        'filter=authorships.institutions.country_code%3ADE%7CUS',
      ],
      [
        'NOT',
        { 'authorships.institutions.country_code': '!DE' },
        'filter=authorships.institutions.country_code%3A%21DE',
      ],
      [
        'no operator',
        { 'authorships.institutions.country_code': 'DE' },
        'filter=authorships.institutions.country_code%3ADE',
      ],
      ['a year range', { publication_year: '2020-2024' }, 'filter=publication_year%3A2020-2024'],
      [
        'a date bound',
        { from_publication_date: '2020-01-01' },
        'filter=from_publication_date%3A2020-01-01',
      ],
      [
        'a literal space',
        { 'authorships.author.id': 'A5023888391 A5014420283' },
        'filter=authorships.author.id%3AA5023888391+A5014420283',
      ],
      [
        'free text holding a space',
        { 'title.search': 'machine learning' },
        'filter=title.search%3Amachine+learning',
      ],
    ])('sends %s exactly as before', async (_label, filters, wire) => {
      expect(await searchWith(filters)).toBe(wire);
    });

    it.each([
      ['DE+US', 'filter=authorships.institutions.country_code%3ADE+US'],
      ['!DE+!FR', 'filter=authorships.institutions.country_code%3A%21DE+%21FR'],
    ])('sends the AND in %s as a raw "+"', async (value, wire) => {
      expect(await searchWith({ 'authorships.institutions.country_code': value })).toBe(wire);
    });

    /**
     * OpenAlex splits a filter value on `|` first, and an alternative holding a `+` — raw or
     * `%2B` — matches nothing: `DE|FR+US` returns the 7,274,418 works with a German institution,
     * not the 1,201,334 in (DE or FR) and US, `DE|FR+` returns the same German set, and
     * `!DE+!FR|US` on institutions returns every institution outside the US. Where `+` means AND,
     * such a value fails before any request.
     */
    it.each([
      ['authorships.institutions.country_code', 'DE|FR+US'],
      ['authorships.institutions.country_code', 'US+DE|FR'],
      ['authorships.institutions.country_code', '!DE+!FR|US'],
      ['authorships.institutions.country_code', 'DE|FR+'],
      ['authorships.institutions.country-code', 'DEU|FRA+USA'],
      ['authorships.institutions.country_code', 'Narnia|FR+US'],
      ['authorships.author.id', 'A5023888391|A5014420283+A5051226891'],
      ['language', 'en|fr+de'],
      ['type', 'article+review|book'],
      ['has_pdf_url', 'true+false|true'],
      ['authorships.institutions.geo.city', 'Tokyo+Kyoto|Osaka'],
      ['raw_affiliation_strings', 'Harvard University+MIT|Yale University'],
      // A space is the AND operator too: an alternative of more than one value drops to its first
      // ID, or matches nothing for a code — the same silent partial a "+" would make. (gh-follow-up)
      ['authorships.author.id', 'A5023888391 A5014420283|A5051226891'],
      ['type', 'article review|book'],
      ['indexed_in', 'crossref pubmed|doaj'],
      ['language', 'en fr|de'],
      // A language segment that names no language is sent as given, so its space is still an AND.
      ['language', 'Scottish Gaelic|en fr'],
      // So is a country path form, its space with it.
      ['authorships.institutions.country_code', 'countries/DE countries/FR|US'],
      // A "+" beside a "|" is read before the conversion, multi-word names included.
      ['authorships.institutions.country_code', 'South Korea|Japan+US'],
    ])('fails %s %j as mixed_and_or_in_filter_value before any request', async (key, value) => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search({ entityType: 'works', filters: { [key]: value } }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining(`Filter ${JSON.stringify(key)} value mixes "|" (OR)`),
        data: { reason: 'mixed_and_or_in_filter_value', filterKey: key },
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    /**
     * Unchanged: where `+` is a literal character — free-text search phrases, DOIs, exactly
     * matched names, `biblio` fields — and in a phrase the caller quoted, which OpenAlex reads
     * as text split on `|`, a `+` beside a `|` is not an AND to lose. Inside the caller's quotes
     * the `+` is literal text and reaches OpenAlex as `%2B`, not a decoded space.
     */
    it.each([
      ['display_name', 'C++|Java', 'filter=display_name%3AC%2B%2B%7CJava'],
      [
        'awards.funder_display_name',
        'Erasmus+|DFG',
        'filter=awards.funder_display_name%3AErasmus%2B%7CDFG',
      ],
      ['biblio.issue', '1+2|3', 'filter=biblio.issue%3A1%2B2%7C3'],
      ['title.search', 'c++|java', 'filter=title.search%3Ac%2B%2B%7Cjava'],
      ['doi', '10.1/a+b|10.1/c', 'filter=doi%3A10.1%2Fa%2Bb%7C10.1%2Fc'],
      [
        'authorships.institutions.geo.city',
        '"Tokyo+Kyoto|Osaka"',
        'filter=authorships.institutions.geo.city%3A%22Tokyo%2BKyoto%7COsaka%22',
      ],
      [
        'raw_affiliation_strings',
        ' !"China+Japan|Korea" ',
        'filter=raw_affiliation_strings%3A+%21%22China%2BJapan%7CKorea%22+',
      ],
    ])(
      'still sends a %s value %j holding "|" and a "+" that is not AND',
      async (key, value, wire) => {
        expect(await searchWith({ [key]: value })).toBe(wire);
      },
    );

    /**
     * A caller who wraps a comma-free value in quotes keeps its `+` as a literal character — the
     * comma path already sent a quoted value's `+` literal, and the comma-free path now matches it.
     * The space form the comma-free path used to send matched nothing where the literal `+` form
     * matched (a `PRISMA+` affiliation: 31 works literal, 0 with the space).
     */
    it.each([
      ['geo.city', '"A+B"', 'filter=geo.city%3A%22A%2BB%22'],
      [
        'raw_affiliation_strings',
        '"PRISMA+ Cluster"',
        'filter=raw_affiliation_strings%3A%22PRISMA%2B+Cluster%22',
      ],
      ['type', '"a+b"', 'filter=type%3A%22a%2Bb%22'],
    ])('keeps "+" literal inside a caller-quoted %s value %j', async (key, value, wire) => {
      expect(await searchWith({ [key]: value })).toBe(wire);
    });

    /**
     * The space-as-AND mix fires only on an interior space inside a `|` alternative. A space at the
     * edge of an alternative, or on a value with no `|`, is not an AND beside an OR, so it reaches
     * the wire as before rather than being refused.
     */
    it.each([
      [
        'authorships.author.id',
        'A5023888391|A5014420283 ',
        'filter=authorships.author.id%3AA5023888391%7CA5014420283+',
      ],
      [
        'authorships.author.id',
        'A5023888391| A5014420283',
        'filter=authorships.author.id%3AA5023888391%7C+A5014420283',
      ],
      ['indexed_in', 'crossref pubmed', 'filter=indexed_in%3Acrossref+pubmed'],
    ])('sends %s value %j rather than refusing its space', async (key, value, wire) => {
      expect(await searchWith({ [key]: value })).toBe(wire);
    });

    /**
     * A `+` stays a literal character where the value is text rather than filter syntax: free-text
     * `.search` filters (a semantic search embeds the characters it is given), and DOIs — SICI
     * supplement DOIs carry one, and `doi:<that DOI>` matches its work only as `%2B`.
     */
    it.each([
      ['title.search', 'c++', 'filter=title.search%3Ac%2B%2B'],
      ['title.search.exact', 'dna+rna', 'filter=title.search.exact%3Adna%2Brna'],
      ['semantic.search', 'C++ templates', 'filter=semantic.search%3AC%2B%2B+templates'],
      [
        'doi',
        '10.1002/1097-0142(19940801)74:3+<1030::aid-cncr2820741510>3.0.co;2-q',
        'filter=doi%3A10.1002%2F1097-0142%2819940801%2974%3A3%2B%3C1030%3A%3Aaid-cncr2820741510%3E3.0.co%3B2-q',
      ],
      [
        'doi_starts_with',
        '10.1002/1097-0142(19940801)74:3+',
        'filter=doi_starts_with%3A10.1002%2F1097-0142%2819940801%2974%3A3%2B',
      ],
      ['awards.doi', '10.1/a+b', 'filter=awards.doi%3A10.1%2Fa%2Bb'],
    ])('keeps the "+" in a %s value literal', async (key, value, wire) => {
      expect(await searchWith({ [key]: value })).toBe(wire);
    });

    /**
     * Dates and URLs are text too. In a timestamp, `+hh:mm` is the UTC offset — OpenAlex reads
     * `from_created_date:2026-10-01T00:00:00+00:00` from `%2B` and `…T00:00:00 00:00` from a raw
     * `+`. A landing-page URL can carry a `+` of its own: W1999130958's
     * `https://doi.org/10.1002/(sici)1097-0142(19980515)82:10+<2057::aid-cncr14>3.0.co;2-a`
     * matches its work as `%2B` and nothing as a raw `+`. `has_pdf_url` is a boolean, not a URL.
     */
    it.each([
      [
        'from_created_date',
        '2026-10-01T00:00:00+00:00',
        'filter=from_created_date%3A2026-10-01T00%3A00%3A00%2B00%3A00',
      ],
      [
        'to_updated_date',
        '2026-10-01T00:00:00+05:30',
        'filter=to_updated_date%3A2026-10-01T00%3A00%3A00%2B05%3A30',
      ],
      [
        'from-created-date',
        '2026-10-01T00:00:00+00:00',
        'filter=from-created-date%3A2026-10-01T00%3A00%3A00%2B00%3A00',
      ],
      ['publication_date', '2020-01-01+x', 'filter=publication_date%3A2020-01-01%2Bx'],
      [
        'primary_location.landing_page_url',
        'https://doi.org/10.1002/(sici)1097-0142(19980515)82:10+<2057::aid-cncr14>3.0.co;2-a',
        'filter=primary_location.landing_page_url%3Ahttps%3A%2F%2Fdoi.org%2F10.1002%2F%28sici%291097-0142%2819980515%2982%3A10%2B%3C2057%3A%3Aaid-cncr14%3E3.0.co%3B2-a',
      ],
      [
        'locations.landing_page_url',
        'https://example.org/a+b',
        'filter=locations.landing_page_url%3Ahttps%3A%2F%2Fexample.org%2Fa%2Bb',
      ],
    ])('keeps the "+" in a %s value literal', async (key, value, wire) => {
      expect(await searchWith({ [key]: value })).toBe(wire);
    });

    /**
     * Exact-match text keys hold stored values with a literal `+`, and a raw `+` matches none of
     * them: works titled `C++` (20) and the keyword `C++` match `display_name` only as `%2B`, as do
     * 202 works in `biblio.issue` `1+2`, 3,932 works whose `awards.funder_display_name` is
     * `Erasmus+`, and the works carrying `awards.funder_award_id` `2.05E+13`.
     */
    it.each([
      ['display_name', 'C++', 'filter=display_name%3AC%2B%2B'],
      ['biblio.issue', '1+2', 'filter=biblio.issue%3A1%2B2'],
      ['biblio.volume', '1+2', 'filter=biblio.volume%3A1%2B2'],
      ['biblio.first_page', '1+', 'filter=biblio.first_page%3A1%2B'],
      ['awards.funder_display_name', 'Erasmus+', 'filter=awards.funder_display_name%3AErasmus%2B'],
      ['awards.funder_award_id', '2.05E+13', 'filter=awards.funder_award_id%3A2.05E%2B13'],
    ])('keeps the "+" in a %s value literal', async (key, value, wire) => {
      expect(await searchWith({ [key]: value })).toBe(wire);
    });

    it('still sends a "+" in has_pdf_url, a boolean, as the AND operator', async () => {
      expect(await searchWith({ has_pdf_url: 'true+false' })).toBe(
        'filter=has_pdf_url%3Atrue+false',
      );
    });

    /**
     * Other text-valued exact-match keys keep the AND reading, which OpenAlex applies to each of
     * them: their stored values carry no `+` a filter could reach. No institution city holds one,
     * `listed_in` and `indexed_in` are fixed vocabularies, and every raw affiliation string seen
     * with a `+` also holds a comma, which sends the value quoted with its `+` literal (gh #115).
     */
    it.each([
      ['geo.city', 'Tokyo+Kyoto', 'filter=geo.city%3ATokyo+Kyoto'],
      [
        'authorships.institutions.geo.city',
        'Tokyo+Kyoto',
        'filter=authorships.institutions.geo.city%3ATokyo+Kyoto',
      ],
      ['raw_affiliation_strings', 'China+Japan', 'filter=raw_affiliation_strings%3AChina+Japan'],
      ['indexed_in', 'crossref+pubmed', 'filter=indexed_in%3Acrossref+pubmed'],
      [
        'primary_location.source.listed_in',
        'doaj+medline',
        'filter=primary_location.source.listed_in%3Adoaj+medline',
      ],
    ])('sends the "+" in a %s value as the AND operator', async (key, value, wire) => {
      expect(await searchWith({ [key]: value })).toBe(wire);
    });

    /** A phrase holding a comma goes out quoted, its space and `+` as any other phrase's. (gh #113) */
    it.each([
      ['title.search.exact', 'cats, dogs', 'filter=title.search.exact%3A%22cats%2C+dogs%22'],
      [
        'abstract.search.exact',
        'c++, java',
        'filter=abstract.search.exact%3A%22c%2B%2B%2C+java%22',
      ],
    ])(
      'sends a comma in a %s value inside the quoted phrase (gh #113)',
      async (key, value, wire) => {
        expect(await searchWith({ [key]: value })).toBe(wire);
      },
    );

    it('carries the raw "+" on both requests of a sampled search', async () => {
      routeFetch({ '/works': emptyList });
      const service = await getService();
      await service.search(
        {
          entityType: 'works',
          filters: { 'authorships.institutions.country_code': 'DE+US' },
          sample: 5,
        },
        createMockContext(),
      );
      const sent = vi.mocked(globalThis.fetch).mock.calls.map(([input]) =>
        new URL(String(input)).search
          .slice(1)
          .split('&')
          .find((pair) => pair.startsWith('filter=')),
      );
      expect(sent).toEqual([
        'filter=authorships.institutions.country_code%3ADE+US',
        'filter=authorships.institutions.country_code%3ADE+US',
      ]);
    });

    it('sends a raw "+" from analyze()', async () => {
      routeFetch({ '/works': () => jsonResponse({ meta: { count: 0 }, group_by: [] }) });
      const service = await getService();
      await service.analyze(
        {
          entityType: 'works',
          groupBy: 'is_oa',
          filters: { 'authorships.institutions.country_code': 'DE+US' },
        },
        createMockContext(),
      );
      expect(sentFilter()).toBe('filter=authorships.institutions.country_code%3ADE+US');
    });

    it('sends a raw "+" from autocomplete()', async () => {
      routeFetch({ '/autocomplete/institutions': () => jsonResponse({ results: [] }) });
      const service = await getService();
      await service.autocomplete(
        {
          entityType: 'institutions',
          query: 'technische',
          filters: { type: 'education+facility' },
        },
        createMockContext(),
      );
      expect(sentFilter()).toBe('filter=type%3Aeducation+facility');
    });
  });

  // --- Multi-word values on exact-match text keys (gh #115) ---

  /**
   * OpenAlex reads an unquoted space in a filter value as AND, so a multi-word name on a key it
   * matches whole — `geo.city:New York` — asks for a city named both `New` and `York` and matches
   * nothing, while `geo.city:"New York"` matches the 1,552 institutions there. A quote around the
   * whole value carries `!` (`"!New York"`, every institution but those 1,552) and `|`
   * (`"New York|Boston"`, 1,552 + 492); a quote around one `|` alternative is read as part of it,
   * and no form ANDs a phrase with another value inside one clause. These read the `filter=` pair
   * as the request put it on the wire.
   */
  describe('multi-word values on exact-match text keys (gh #115)', () => {
    /** The `filter=` pair of the last request, as sent. */
    function sentFilter(): string | undefined {
      const call = vi.mocked(globalThis.fetch).mock.lastCall;
      if (!call) throw new Error('fetch was not called');
      return new URL(String(call[0])).search
        .slice(1)
        .split('&')
        .find((pair) => pair.startsWith('filter='));
    }

    async function searchWith(
      entityType: EntityType,
      filters: Record<string, string>,
    ): Promise<string | undefined> {
      routeFetch({
        [`/${entityType}`]: () => jsonResponse({ meta: { count: 0, per_page: 25 }, results: [] }),
      });
      const service = await getService();
      await service.search({ entityType, filters }, createMockContext());
      return sentFilter();
    }

    it.each([
      [
        'works',
        'awards.funder_display_name',
        'National Science Foundation',
        'filter=awards.funder_display_name%3A%22National+Science+Foundation%22',
      ],
      ['institutions', 'geo.city', 'New York', 'filter=geo.city%3A%22New+York%22'],
      [
        'works',
        'authorships.institutions.geo.city',
        'New York',
        'filter=authorships.institutions.geo.city%3A%22New+York%22',
      ],
      ['institutions', 'geo.region', 'New York', 'filter=geo.region%3A%22New+York%22'],
      [
        'authors',
        'last_known_institutions.geo.region',
        'New York',
        'filter=last_known_institutions.geo.region%3A%22New+York%22',
      ],
      [
        'sources',
        'display_name',
        'Nature Communications',
        'filter=display_name%3A%22Nature+Communications%22',
      ],
      [
        'works',
        'display_name',
        'Attention Is All You Need',
        'filter=display_name%3A%22Attention+Is+All+You+Need%22',
      ],
      [
        'works',
        'raw_affiliation_strings',
        'Harvard University',
        'filter=raw_affiliation_strings%3A%22Harvard+University%22',
      ],
      [
        'works',
        'raw-affiliation-strings',
        'Harvard University',
        'filter=raw-affiliation-strings%3A%22Harvard+University%22',
      ],
      [
        'works',
        'awards.funder_award_id',
        'DE AC02 05CH11231',
        'filter=awards.funder_award_id%3A%22DE+AC02+05CH11231%22',
      ],
      ['works', 'biblio.issue', 'Supplement 1', 'filter=biblio.issue%3A%22Supplement+1%22'],
      ['authors', 'block_key', 'j priem', 'filter=block_key%3A%22j+priem%22'],
      [
        'authors',
        'parsed_longest_name.first',
        'Mary Ann',
        'filter=parsed_longest_name.first%3A%22Mary+Ann%22',
      ],
    ] as const)(
      'on %s, sends a %s value with a space as one quoted phrase',
      async (entityType, key, value, wire) => {
        expect(await searchWith(entityType, { [key]: value })).toBe(wire);
      },
    );

    /**
     * The quote goes around the whole value, operators included: `"!New York"` and
     * `!"New York"` both match the 141,903 institutions outside New York, and
     * `"National Science Foundation|National Institutes of Health"` matches the works funded by
     * either. A `+` on a key that keeps it literal stays a literal inside the phrase.
     */
    it.each([
      ['institutions', 'geo.city', '!New York', 'filter=geo.city%3A%22%21New+York%22'],
      ['institutions', 'geo.city', 'New York|Boston', 'filter=geo.city%3A%22New+York%7CBoston%22'],
      [
        'works',
        'awards.funder_display_name',
        'National Science Foundation|National Institutes of Health',
        'filter=awards.funder_display_name%3A%22National+Science+Foundation%7CNational+Institutes+of+Health%22',
      ],
      ['works', 'display_name', 'C++ Primer', 'filter=display_name%3A%22C%2B%2B+Primer%22'],
      // quoted or not, `null` asks for the records with no value
      ['institutions', 'geo.city', 'null ', 'filter=geo.city%3A%22null%22'],
    ] as const)(
      'on %s, sends the %s value %j as one quoted phrase',
      async (entityType, key, value, wire) => {
        expect(await searchWith(entityType, { [key]: value })).toBe(wire);
      },
    );

    /**
     * Unchanged: values with no space between words, values the caller already quoted (a leading
     * `!` aside), every key that is not exact-match text — IDs, codes, free-text search — and a
     * name ANDed with `+` on a key where `+` is AND, which no single clause can express.
     */
    it.each([
      ['institutions', 'geo.city', 'Tokyo', 'filter=geo.city%3ATokyo'],
      ['institutions', 'geo.city', '!null', 'filter=geo.city%3A%21null'],
      ['institutions', 'geo.city', 'Tokyo+Kyoto', 'filter=geo.city%3ATokyo+Kyoto'],
      ['institutions', 'geo.city', 'New York+Boston', 'filter=geo.city%3ANew+York+Boston'],
      [
        'works',
        'raw_affiliation_strings',
        'Harvard University+MIT',
        'filter=raw_affiliation_strings%3AHarvard+University+MIT',
      ],
      [
        'works',
        'awards.funder_display_name',
        '"National Science Foundation"',
        'filter=awards.funder_display_name%3A%22National+Science+Foundation%22',
      ],
      ['institutions', 'geo.city', '!"New York"', 'filter=geo.city%3A%21%22New+York%22'],
      [
        'works',
        'authorships.institutions.lineage',
        'I136199984 I27837315',
        'filter=authorships.institutions.lineage%3AI136199984+I27837315',
      ],
      ['works', 'indexed_in', 'crossref pubmed', 'filter=indexed_in%3Acrossref+pubmed'],
      ['works', 'language', 'Old English', 'filter=language%3AOld+English'],
      ['works', 'display_name.search', 'New York', 'filter=display_name.search%3ANew+York'],
      [
        'works',
        'raw_affiliation_strings.search',
        'Harvard University',
        'filter=raw_affiliation_strings.search%3AHarvard+University',
      ],
      [
        'works',
        'title.search.exact',
        'machine learning',
        'filter=title.search.exact%3Amachine+learning',
      ],
    ] as const)('on %s, sends the %s value %j as before', async (entityType, key, value, wire) => {
      expect(await searchWith(entityType, { [key]: value })).toBe(wire);
    });

    /**
     * A comma inside a phrase is part of it: raw affiliation strings almost always carry one.
     * OpenAlex reads the comma inside the quotes as text, not as its clause separator —
     * `raw_affiliation_strings:"Associazione Meteonetwork OdV, Milano, Italy"` matches that
     * string's 129,488 works, beside another clause in either order — and reads the quoted value
     * as the other phrases are read: `|` ORs (`"…, Italy|University of California, Berkeley"`,
     * 129,488 + 92,012), a leading `!` negates the whole value, and a `+` is the literal character
     * (`"PRISMA+ Cluster of Excellence & …, Mainz, Germany"` matches its 31 works only as `%2B`).
     * So the value goes out as a free-text search phrase does — whole, quoted, `+` literal.
     * (gh #115)
     */
    it.each([
      [
        'works',
        'raw_affiliation_strings',
        'Associazione Meteonetwork OdV, Milano, Italy',
        'filter=raw_affiliation_strings%3A%22Associazione+Meteonetwork+OdV%2C+Milano%2C+Italy%22',
      ],
      [
        'works',
        'raw_affiliation_strings',
        'PRISMA+ Cluster of Excellence & Mainz Institute for Theoretical Physics, Johannes Gutenberg University, 55099, Mainz, Germany',
        'filter=raw_affiliation_strings%3A%22PRISMA%2B+Cluster+of+Excellence+%26+Mainz+Institute+for+Theoretical+Physics%2C+Johannes+Gutenberg+University%2C+55099%2C+Mainz%2C+Germany%22',
      ],
      [
        'works',
        'raw_affiliation_strings',
        'Associazione Meteonetwork OdV, Milano, Italy|University of California, Berkeley',
        'filter=raw_affiliation_strings%3A%22Associazione+Meteonetwork+OdV%2C+Milano%2C+Italy%7CUniversity+of+California%2C+Berkeley%22',
      ],
      [
        'works',
        'raw_affiliation_strings',
        '!University of California, Berkeley',
        'filter=raw_affiliation_strings%3A%22%21University+of+California%2C+Berkeley%22',
      ],
      [
        'works',
        'raw_affiliation_strings',
        'PRISMA+, Mainz|University of California, Berkeley',
        'filter=raw_affiliation_strings%3A%22PRISMA%2B%2C+Mainz%7CUniversity+of+California%2C+Berkeley%22',
      ],
      [
        'works',
        'raw-affiliation-strings',
        'University of California, Berkeley',
        'filter=raw-affiliation-strings%3A%22University+of+California%2C+Berkeley%22',
      ],
      [
        'authors',
        'last_known_institutions.geo.city',
        'Washington, D.C.',
        'filter=last_known_institutions.geo.city%3A%22Washington%2C+D.C.%22',
      ],
      [
        'authors',
        'parsed_longest_name.suffix',
        'Jr., PhD',
        'filter=parsed_longest_name.suffix%3A%22Jr.%2C+PhD%22',
      ],
      [
        'works',
        'awards.funder_display_name',
        'Ministry of Education, Culture, Sports, Science and Technology',
        'filter=awards.funder_display_name%3A%22Ministry+of+Education%2C+Culture%2C+Sports%2C+Science+and+Technology%22',
      ],
      [
        'institutions',
        'display_name',
        'University of California, Berkeley',
        'filter=display_name%3A%22University+of+California%2C+Berkeley%22',
      ],
      [
        'works',
        'display_name',
        'Cancer statistics, 2020',
        'filter=display_name%3A%22Cancer+statistics%2C+2020%22',
      ],
      ['institutions', 'geo.city', 'New York, NY', 'filter=geo.city%3A%22New+York%2C+NY%22'],
      ['works', 'biblio.issue', '1,2', 'filter=biblio.issue%3A%221%2C2%22'],
      ['authors', 'block_key', 'smith, j', 'filter=block_key%3A%22smith%2C+j%22'],
    ] as const)(
      'on %s, sends a %s value holding a comma as one quoted phrase: %j',
      async (entityType, key, value, wire) => {
        expect(await searchWith(entityType, { [key]: value })).toBe(wire);
      },
    );

    /**
     * A comma value the caller already quoted goes out as written — `!` outside the quotes
     * negates it as well (`!"…, Italy"`, every work but those 129,488). To OR two comma phrases,
     * the caller wraps the whole value once (`A, B|C, D` → `"A, B|C, D"`); quoting each alternative
     * separately leaves a `"` mid-value, which OpenAlex cannot read, so it is refused below.
     */
    it.each([
      [
        'raw_affiliation_strings',
        '"University of California, Berkeley"',
        'filter=raw_affiliation_strings%3A%22University+of+California%2C+Berkeley%22',
      ],
      [
        'raw_affiliation_strings',
        '!"University of California, Berkeley"',
        'filter=raw_affiliation_strings%3A%21%22University+of+California%2C+Berkeley%22',
      ],
      [
        'raw_affiliation_strings',
        'University of California, Berkeley|Stanford University, Stanford',
        'filter=raw_affiliation_strings%3A%22University+of+California%2C+Berkeley%7CStanford+University%2C+Stanford%22',
      ],
    ] as const)('sends the quoted %s value %j as written', async (key, value, wire) => {
      expect(await searchWith('works', { [key]: value })).toBe(wire);
    });

    /**
     * Elsewhere a comma can only be read as OpenAlex's clause separator, so it still fails before
     * any request — on keys that merely resemble a phrase key too.
     */
    it.each([
      ['works', 'publication_year', '2020,2021'],
      ['works', 'authorships.author.id', 'A5023888391,A5014420283'],
      ['works', 'type', 'article, review'],
      ['works', 'authorships.institutions.country_code', 'DE,FR'],
      ['works', 'language', 'en, fr'],
      ['works', 'primary_location.source.type', 'journal, book series'],
      ['awards', 'funding_type', 'grant, contract'],
      ['awards', 'lead_investigator.orcid', '0000-0001-6187-6610, 0000-0002-1825-0097'],
      ['institutions', 'display_name_alternatives', 'UC Berkeley, Cal'],
      ['institutions', 'geo.city_id', 'New York, NY'],
    ] as const)(
      'on %s, still refuses a comma in %s %j before any request',
      async (entityType, key, value) => {
        routeFetch({});
        const service = await getService();
        await expect(
          service.search({ entityType, filters: { [key]: value } }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(`Filter ${JSON.stringify(key)} value contains a comma`),
          data: { reason: 'comma_in_filter_value', filterKey: key },
        });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      },
    );

    it('quotes the phrase on analyze() and autocomplete() requests too', async () => {
      routeFetch({
        '/works': () => jsonResponse({ meta: { count: 0 }, group_by: [] }),
        '/autocomplete/institutions': () => jsonResponse({ results: [] }),
      });
      const service = await getService();
      await service.analyze(
        {
          entityType: 'works',
          groupBy: 'is_oa',
          filters: { 'awards.funder_display_name': 'National Science Foundation' },
        },
        createMockContext(),
      );
      expect(sentFilter()).toBe(
        'filter=awards.funder_display_name%3A%22National+Science+Foundation%22',
      );
      await service.autocomplete(
        { entityType: 'institutions', query: 'columbia', filters: { 'geo.city': 'New York' } },
        createMockContext(),
      );
      expect(sentFilter()).toBe('filter=geo.city%3A%22New+York%22');
    });

    it('quotes a comma phrase on analyze() and autocomplete() requests too', async () => {
      routeFetch({
        '/works': () => jsonResponse({ meta: { count: 0 }, group_by: [] }),
        '/autocomplete/institutions': () => jsonResponse({ results: [] }),
      });
      const service = await getService();
      await service.analyze(
        {
          entityType: 'works',
          groupBy: 'publication_year',
          filters: { raw_affiliation_strings: 'Associazione Meteonetwork OdV, Milano, Italy' },
        },
        createMockContext(),
      );
      expect(sentFilter()).toBe(
        'filter=raw_affiliation_strings%3A%22Associazione+Meteonetwork+OdV%2C+Milano%2C+Italy%22',
      );
      await service.autocomplete(
        {
          entityType: 'institutions',
          query: 'berkeley',
          filters: { display_name: 'University of California, Berkeley' },
        },
        createMockContext(),
      );
      expect(sentFilter()).toBe('filter=display_name%3A%22University+of+California%2C+Berkeley%22');
    });

    /**
     * Five more keys OpenAlex matches whole: awards `funder_scheme` and
     * `lead_investigator.affiliation.country`, and the three works `raw_type` keys. Unquoted,
     * `funder_scheme:Standard Grant` matches nothing and `locations.raw_type:Journal Article` the
     * 576 works carrying both words as separate types; quoted, 359,223 awards and 32,970,183 works.
     * `|` ORs and `!` negates inside the one pair of quotes: `"Standard Grant|Continuing Grant"`
     * 514,844, `"!Standard Grant"` every award but those 359,223 (2026-12-15).
     */
    describe('awards text and works raw_type keys (gh #169)', () => {
      const WHOLE_TEXT_KEYS = [
        ['awards', 'funder_scheme'],
        ['awards', 'lead_investigator.affiliation.country'],
        ['works', 'best_oa_location.raw_type'],
        ['works', 'locations.raw_type'],
        ['works', 'primary_location.raw_type'],
      ] as const;

      /**
       * Matched by word, so a space already asks for every word and only a comma needs the quotes:
       * `lead_investigator.affiliation.name:"University of California, Berkeley"` matches 14,554
       * awards, and `"…, Berkeley|Harvard University"` 27,429 (2026-12-15).
       */
      const WORD_MATCHED_KEYS = [
        ['awards', 'lead_investigator.affiliation.name'],
        ['awards', 'lead_investigator.family_name'],
        ['awards', 'lead_investigator.given_name'],
      ] as const;

      const EVERY_KEY = [...WHOLE_TEXT_KEYS, ...WORD_MATCHED_KEYS];

      it.each(WHOLE_TEXT_KEYS)(
        'on %s, sends a %s value holding a space as one quoted phrase',
        async (entityType, key) => {
          const sent = (value: string) => searchWith(entityType, { [key]: value });
          expect(await sent('Standard Grant')).toBe(`filter=${key}%3A%22Standard+Grant%22`);
          expect(await sent('!Standard Grant')).toBe(`filter=${key}%3A%22%21Standard+Grant%22`);
          expect(await sent('Standard Grant|R01')).toBe(
            `filter=${key}%3A%22Standard+Grant%7CR01%22`,
          );
        },
      );

      it.each(EVERY_KEY)(
        'on %s, sends a %s value holding a comma as one quoted phrase',
        async (entityType, key) => {
          const sent = (value: string) => searchWith(entityType, { [key]: value });
          expect(await sent('Cruz, Maria')).toBe(`filter=${key}%3A%22Cruz%2C+Maria%22`);
          expect(await sent('!Cruz, Maria')).toBe(`filter=${key}%3A%22%21Cruz%2C+Maria%22`);
          expect(await sent('Cruz, Maria|Smith')).toBe(
            `filter=${key}%3A%22Cruz%2C+Maria%7CSmith%22`,
          );
          expect(await sent('"Cruz, Maria"')).toBe(`filter=${key}%3A%22Cruz%2C+Maria%22`);
          expect(await sent('!"Cruz, Maria"')).toBe(`filter=${key}%3A%21%22Cruz%2C+Maria%22`);
        },
      );

      it.each(EVERY_KEY)(
        'on %s, sends a %s value that needs no quotes as written',
        async (entityType, key) => {
          const sent = (value: string) => searchWith(entityType, { [key]: value });
          expect(await sent('R01')).toBe(`filter=${key}%3AR01`);
          expect(await sent('!R01')).toBe(`filter=${key}%3A%21R01`);
          expect(await sent('R01|R21')).toBe(`filter=${key}%3AR01%7CR21`);
          expect(await sent('journal-article')).toBe(`filter=${key}%3Ajournal-article`);
          expect(await sent('"Standard Grant"')).toBe(`filter=${key}%3A%22Standard+Grant%22`);
          expect(await sent('!"Standard Grant"')).toBe(`filter=${key}%3A%21%22Standard+Grant%22`);
        },
      );

      it.each(EVERY_KEY.filter(([, key]) => key !== 'funder_scheme'))(
        'on %s, sends the "+" of an unquoted %s value as AND',
        async (entityType, key) => {
          expect(await searchWith(entityType, { [key]: 'journal-article+posted-content' })).toBe(
            `filter=${key}%3Ajournal-article+posted-content`,
          );
        },
      );

      it.each(WORD_MATCHED_KEYS)(
        'on %s, leaves the spaces of a %s value with no comma as AND',
        async (entityType, key) => {
          expect(await searchWith(entityType, { [key]: 'Mary Ann' })).toBe(
            `filter=${key}%3AMary+Ann`,
          );
          await expect(searchWith(entityType, { [key]: 'Mary Ann|John' })).rejects.toMatchObject({
            data: { reason: 'mixed_and_or_in_filter_value', filterKey: key },
          });
          await expect(searchWith(entityType, { [key]: 'Mary+Ann|John' })).rejects.toMatchObject({
            data: { reason: 'mixed_and_or_in_filter_value', filterKey: key },
          });
        },
      );

      /**
       * A caller's quotes make the spaces text:
       * `"University of California Berkeley|Harvard University"` matches the same 27,429.
       */
      it.each(WORD_MATCHED_KEYS)(
        'on %s, sends a quoted %s value holding "|" as written',
        async (entityType, key) => {
          expect(await searchWith(entityType, { [key]: '"Mary Ann|John"' })).toBe(
            `filter=${key}%3A%22Mary+Ann%7CJohn%22`,
          );
          expect(await searchWith(entityType, { [key]: '"R+D Lab|John"' })).toBe(
            `filter=${key}%3A%22R%2BD+Lab%7CJohn%22`,
          );
        },
      );

      it.each([
        ['Standard "Continuing Grant', WHOLE_TEXT_KEYS],
        ['Cruz "Maria, Ann"', WHOLE_TEXT_KEYS],
        ['Standard "Continuing" Grant|R01', WHOLE_TEXT_KEYS],
        ['Cruz, "Maria"', WORD_MATCHED_KEYS],
        ['"Cruz, Maria"|"Smith, Ann"', EVERY_KEY],
      ] as const)('refuses a double quote inside the phrase %j', async (value, keys) => {
        for (const [entityType, key] of keys) {
          await expect(searchWith(entityType, { [key]: value })).rejects.toMatchObject({
            data: { reason: 'quote_in_filter_value', filterKey: key },
          });
        }
      });

      /**
       * A value OpenAlex stores with whitespace at its ends matches only with it: `Small Grant ` 18
       * awards, `Small Grant` 34. Typed by accident it must not cost the match, so it goes out both
       * ways. Only a quote pair of its own keeps an alternative's ends in a list: in
       * `"Small Grant |R01"` OpenAlex trims the first. (gh #180, 2026-12-15)
       */
      it.each([
        ['Small Grant ', '"Small Grant"|"Small Grant "'],
        [' Projets ad-hoc', '"Projets ad-hoc"|" Projets ad-hoc"'],
        ['Fiksu kaupunki\u00a0 \u00a0', '"Fiksu kaupunki"|"Fiksu kaupunki\u00a0 \u00a0"'],
        ['Image ', '"Image"|"Image "'],
        ['!Small Grant ', '"!Small Grant"|"Small Grant "'],
        [' ! Small Grant ', '"!Small Grant"|"Small Grant "'],
        ['Small Grant |R01', '"Small Grant"|"Small Grant "|"R01"'],
        ['Small Grant | null ', '"Small Grant"|"Small Grant "|"null"'],
        ['Cruz, Maria ', '"Cruz, Maria"|"Cruz, Maria "'],
        ['!Cruz, Maria |Smith', '"!Cruz, Maria"|"Cruz, Maria "|"Smith"'],
        ['"Small Grant "', '"Small Grant "'],
      ])('sends %j both trimmed and as given', async (value, sent) => {
        for (const [entityType, key] of WHOLE_TEXT_KEYS) {
          const filter = await searchWith(entityType, { [key]: value });
          expect(new URLSearchParams(filter).get('filter')).toBe(`${key}:${sent}`);
        }
      });

      it('sends a list trimmed when both forms of each value would pass 100 alternatives', async () => {
        const list = (count: number) => Array.from({ length: count }, (_, i) => `a ${i} `);
        const sent = async (count: number) =>
          new URLSearchParams(
            await searchWith('awards', { funder_scheme: list(count).join('|') }),
          ).get('filter');
        expect((await sent(50))?.split('|')).toHaveLength(100);
        expect(await sent(51)).toBe(`funder_scheme:"${list(51).join('|').trim()}"`);
      });

      /**
       * OpenAlex refuses a request line over 8,190 bytes with HTTP 400. Nine Cyrillic schemes joined
       * with " | " match 3,753 awards sent once each, and are refused sent both ways. (2026-12-16)
       */
      it.each([
        [
          'search',
          (service: Service, filters: Record<string, string>) =>
            service.search({ entityType: 'awards', filters }, createMockContext()),
        ],
        [
          'analyze',
          (service: Service, filters: Record<string, string>) =>
            service.analyze(
              { entityType: 'awards', groupBy: 'funder.id', filters },
              createMockContext(),
            ),
        ],
        [
          'autocomplete',
          (service: Service, filters: Record<string, string>) =>
            service.autocomplete(
              { entityType: 'works', query: 'grant', filters },
              createMockContext(),
            ),
        ],
      ] as const)(
        '%s sends padded values trimmed alone when both forms would pass the URL length OpenAlex reads',
        async (_label, send) => {
          const body = { meta: { count: 0, per_page: 25 }, results: [], group_by: [] };
          routeFetch({
            '/awards': () => jsonResponse(body),
            '/autocomplete/works': () => jsonResponse(body),
          });
          const service = await getService();
          const sentFor = async (schemes: string[]) => {
            await send(service, { funder_scheme: schemes.join(' | '), currency: 'RUB' });
            const url = lastFetchUrl();
            expect(url.href.length).toBeLessThanOrEqual(8_190);
            return url.searchParams.get('filter');
          };
          const schemes = Array.from({ length: 10 }, (_, i) => `${'конкурс '.repeat(10)}${i}`);

          expect(await sentFor(schemes)).toBe(`funder_scheme:"${schemes.join('|')}",currency:RUB`);
          expect(await sentFor(schemes.slice(0, 2))).toBe(
            `funder_scheme:"${schemes[0]}"|"${schemes[0]} "|"${schemes[1]}"|" ${schemes[1]}",currency:RUB`,
          );
        },
      );

      it('trims a word-matched name with a comma, whose ends no match turns on', async () => {
        for (const [entityType, key] of WORD_MATCHED_KEYS) {
          expect(await searchWith(entityType, { [key]: ' Cruz, Maria ' })).toBe(
            `filter=${key}%3A%22Cruz%2C+Maria%22`,
          );
        }
      });

      /** An award has one scheme, so a `+` there could only AND two that never meet. (gh #180) */
      it.each([
        [
          'Proyectos de I+D+I (Generación de Conocimiento)',
          '"Proyectos de I+D+I (Generación de Conocimiento)"',
        ],
        ['Biodiversa+', 'Biodiversa+'],
        ['Biodiversa+|Standard Grant', '"Biodiversa+|Standard Grant"'],
      ])('keeps the "+" of the funding scheme %j literal', async (value, sent) => {
        const filter = await searchWith('awards', { funder_scheme: value });
        expect(filter).toContain('%2B');
        expect(new URLSearchParams(filter).get('filter')).toBe(`funder_scheme:${sent}`);
      });

      /**
       * OpenAlex stores schemes such as `["Preventieprogramma 4"]` (541 awards) and matches one
       * inside the outer pair. Its clause split counts every quote, so the value's own must pair up
       * with no comma between them, which is what keeps a following clause apart. (gh #180)
       */
      it.each([
        ['["Preventieprogramma 4"]', '"["Preventieprogramma 4"]"'],
        ['!["Preventieprogramma 4"]', '"!["Preventieprogramma 4"]"'],
        ['Standard "Continuing" Grant', '"Standard "Continuing" Grant"'],
        ['Plan "A": a, b', '"Plan "A": a, b"'],
        ['["Preventieprogramma 4"] ', '"["Preventieprogramma 4"]"'],
        ['["Sportimpuls"]', '["Sportimpuls"]'],
        ['["Sportimpuls"]|Fellowship ', '["Sportimpuls"]|Fellowship '],
      ])('sends %j, which holds paired double quotes of its own', async (value, sent) => {
        for (const [entityType, key] of WHOLE_TEXT_KEYS) {
          const filter = await searchWith(entityType, { [key]: value });
          expect(new URLSearchParams(filter).get('filter')).toBe(`${key}:${sent}`);
        }
      });

      /**
       * The field holds each funder's own spelling of a country, so a code or name is never
       * converted.
       */
      it.each(['US', 'USA', 'uk', '276', 'Germany', 'Narnia'])(
        'sends the lead investigator country %j as written',
        async (value) => {
          expect(
            await searchWith('awards', { 'lead_investigator.affiliation.country': value }),
          ).toBe(`filter=lead_investigator.affiliation.country%3A${value}`);
        },
      );

      it('ORs four spellings of a lead investigator country in one quoted value', async () => {
        expect(
          await searchWith('awards', {
            'lead_investigator.affiliation.country': 'United States|UNITED STATES|USA|US',
          }),
        ).toBe(
          'filter=lead_investigator.affiliation.country%3A%22United+States%7CUNITED+STATES%7CUSA%7CUS%22',
        );
      });

      it('reads a hyphenated key spelling the same way', async () => {
        expect(await searchWith('works', { 'locations.raw-type': 'Journal Article' })).toBe(
          'filter=locations.raw-type%3A%22Journal+Article%22',
        );
        expect(await searchWith('awards', { 'lead-investigator.family-name': 'Cruz, Maria' })).toBe(
          'filter=lead-investigator.family-name%3A%22Cruz%2C+Maria%22',
        );
      });

      /** `type` is matched by word on both keys: `book series` unquoted already finds them. */
      it.each([
        ['sources', 'type'],
        ['works', 'primary_location.source.type'],
      ] as const)('on %s, leaves %s "book series" unquoted', async (entityType, key) => {
        expect(await searchWith(entityType, { [key]: 'book series' })).toBe(
          `filter=${key}%3Abook+series`,
        );
      });
    });
  });

  // --- Country and language filter values (gh #101) ---

  describe('native filter clauses', () => {
    it.each([
      ['issn:0920-8542', { issn: '0920-8542' }],
      ['doi:https://doi.org/10.1136/bmj.n160', { doi: 'https://doi.org/10.1136/bmj.n160' }],
      [
        'title.search:"graph, neural",type:article',
        { 'title.search': '"graph, neural"', type: 'article' },
      ],
      [
        'title.search:"graph neural" networks,type:article',
        { 'title.search': '"graph neural" networks', type: 'article' },
      ],
      ['type: article ', { type: ' article ' }],
      ['type:', { type: '' }],
      ['__proto__:value,constructor:other', { ['__proto__']: 'value', constructor: 'other' }],
      ['year:2020,publication_year:2024', { year: '2020', publication_year: '2024' }],
    ])('preserves %j', (input, expected) => {
      expect(parseNativeFilters(input)).toEqual(expected);
    });

    it.each([
      ['type:article,type:book', 'duplicate_filter_string_key'],
      ['title.search:graph, rag', 'invalid_filter_string'],
      ['title.search:"graph,neural', 'invalid_filter_string'],
      ['type:article,,year:2024', 'invalid_filter_string'],
      ['type:article,   :value', 'invalid_filter_string'],
    ])('refuses %j with a typed record-form recovery', (input, reason) => {
      expect(() => parseNativeFilters(input)).toThrow(
        expect.objectContaining({
          data: expect.objectContaining({
            reason,
            recovery: { hint: expect.stringContaining('record object') },
          }),
        }),
      );
    });
  });

  /**
   * OpenAlex writes a numeric range with a hyphen, both ends inclusive and either end open:
   * `50-` is ≥ 50 and `-2022` is ≤ 2022. On a numeric key each `|` alternative written `>=N`,
   * `<=N`, or `a..b` goes out as that range; every other alternative goes out byte-for-byte, and a
   * form OpenAlex cannot read fails before any request. (gh #133)
   */
  describe('numeric ranges (gh #133)', () => {
    async function sentFilter(filters: Record<string, string>, entityType: EntityType = 'works') {
      const service = await getService();
      await service.search({ entityType, filters }, createMockContext());
      return lastFetchUrl().searchParams.get('filter');
    }

    it('pins NUMERIC_FILTER_KEYS to the catalog keys that answer ">=1" with "must be a number"', async () => {
      const { NUMERIC_FILTER_KEYS } = await import('@/services/openalex/filter-values.js');
      expect([...NUMERIC_FILTER_KEYS].sort()).toEqual([
        'amount',
        'amount_usd',
        'apc_list.value',
        'apc_list.value_usd',
        'apc_paid.value',
        'apc_paid.value_usd',
        'apc_prices.price',
        'apc_usd',
        'authors_count',
        'awards_count',
        'child_works_count',
        'citation_normalized_percentile.value',
        'cited_by_count',
        'cited_by_percentile_year.max',
        'cited_by_percentile_year.min',
        'countries_distinct_count',
        'end_year',
        'first_publication_year',
        'funded_outputs_count',
        'fwci',
        'hierarchy_level',
        'institutions_distinct_count',
        'is_high_oa_rate_since_year',
        'is_in_doaj_since_year',
        'last_publication_year',
        'locations_count',
        'oa_flip_year',
        'primary_location.source.summary_stats.2yr_mean_citedness',
        'primary_location.source.summary_stats.h_index',
        'publication_year',
        'referenced_works_count',
        'reviewed_by_count',
        'start_year',
        'sub_awards_count',
        'summary_stats.2yr_mean_citedness',
        'summary_stats.h_index',
        'summary_stats.i10_index',
        'sustainable_development_goals.score',
        'works_count',
        'works_count_with_children',
        'works_count_with_children_and_predecessors',
      ]);
    });

    /** Forms OpenAlex reads today, and `>=`/`..` on keys outside the numeric set. */
    it.each([
      ['cited_by_count', '>49'],
      ['cited_by_count', '<50'],
      ['publication_year', '2020-2022'],
      ['publication_year', '2020-'],
      ['publication_year', '-2022'],
      ['publication_year', '!2020'],
      ['publication_year', '!2020-2022'],
      ['publication_year', '> 2020'],
      ['cited_by_count', '>1e3'],
      ['publication_year', '2020|>2020'],
      ['cited_by_count', '>-1'],
      ['cited_by_count', '<0'],
      ['cited_by_count', '!0'],
      ['cited_by_count', '0-0'],
      ['publication_year', ' 2020 | 2021'],
      ['child_works_count', '>1'],
      ['child_works_count', '1-'],
      ['reviewed_by_count', '>1'],
      ['reviewed_by_count', '1-'],
      ['biblio.volume', '>=1'],
      ['isbn', '978-0-521-41308-4'],
      ['isbn', '9780521413084'],
      ['ids.isbn', '0521413087'],
      ['display_name', '1..2'],
      ['publication_date', '>=2020-01-01'],
      ['title.search', '2020..2022'],
    ])('sends %s:%s byte-for-byte', async (key, value) => {
      expect(await sentFilter({ [key]: value })).toBe(`${key}:${value}`);
    });

    it.each([
      ['cited_by_count', '>=50', '50-'],
      ['publication_year', '<=2022', '-2022'],
      ['publication_year', '2020..2022', '2020-2022'],
      ['publication_year', '2020..', '2020-'],
      ['publication_year', '..2022', '-2022'],
      ['publication_year', '!2020..2022', '!2020-2022'],
      ['publication_year', '>=2020|2010', '2020-|2010'],
      ['publication_year', '2020|>2020|<=2010', '2020|>2020|-2010'],
      ['publication_year', ' 2020 |>=2021', ' 2020 |2021-'],
      ['cited_by_count', '>=1.5', '1.5-'],
      ['fwci', '>=25.2322', '25.2322-'],
      ['fwci', '<=25.2322', '-25.2322'],
      ['cited_by_count', '>= 50', '50-'],
      ['publication_year', '2020 .. 2022', '2020-2022'],
      ['publication_year', ' ! 2020 .. 2022 ', '!2020-2022'],
      ['publication_year', '2020..2020', '2020-2020'],
      ['cited_by_count', '007..7', '007-7'],
      ['fwci', '1.50..1.5', '1.50-1.5'],
      ['cited-by-count', '>=50', '50-'],
      // The numeric keys on which OpenAlex answers a negated comparison or open range:
      // `child_works_count:!>1` 297,136,560 works, all but the 2,560,242 above 1 (2026-12-14).
      ['child_works_count', '!>=5', '!5-'],
      ['child_works_count', '!<=5', '!-5'],
      ['child_works_count', '!5..', '!5-'],
      ['child_works_count', '!>1', '!>1'],
      ['child_works_count', '!5-', '!5-'],
      ['child-works-count', '!5-', '!5-'],
      ['reviewed_by_count', '!<3', '!<3'],
      ['reviewed_by_count', '!-5', '!-5'],
      ['primary_location.source.summary_stats.h_index', '!>1', '!>1'],
      ['primary_location.source.summary_stats.2yr_mean_citedness', '!>=5', '!5-'],
      ['sub_awards_count', '!<5', '!<5'],
      ['child_works_count', '>=1', '1-'],
      ['child_works_count', '<=5', '-5'],
      ['child_works_count', '1..5', '1-5'],
      ['reviewed_by_count', '>=1', '1-'],
      ['reviewed_by_count', '<=5', '-5'],
      ['reviewed_by_count', '1..5', '1-5'],
    ])('sends %s:%s as the OpenAlex range %s', async (key, value, range) => {
      expect(await sentFilter({ [key]: value })).toBe(`${key}:${range}`);
    });

    it('rewrites a key that is numeric on another entity type the same way', async () => {
      expect(await sentFilter({ 'summary_stats.h_index': '>=50' }, 'authors')).toBe(
        'summary_stats.h_index:50-',
      );
    });

    it('ANDs an alias pair after rewriting each, in either key order', async () => {
      expect(await sentFilter({ year: '>=2021', publication_year: '2020..2022' })).toBe(
        'publication_year:2021-,publication_year:2020-2022',
      );
      expect(await sentFilter({ publication_year: '2020..2022', year: '>=2021' })).toBe(
        'publication_year:2020-2022,publication_year:2021-',
      );
    });

    it.each([
      ['cited_by_count', '>=-1', 'negative bound'],
      ['cited_by_count', '-5..5', 'negative bound'],
      ['publication_year', '<=-2022', 'negative bound'],
      ['publication_year', '2024..2020', 'high bound first'],
      ['publication_year', '2024-2020', 'high bound first'],
      ['publication_year', '!2024-2020', 'high bound first'],
      ['fwci', '2.5..1.5', 'high bound first'],
      ['fwci', '0.30000000000000001..0.3', 'high bound first'],
      ['child_works_count', '10-1', 'high bound first'],
      ['child_works_count', '10..1', 'high bound first'],
      ['reviewed_by_count', '10-1', 'high bound first'],
      ['reviewed_by_count', '10..1', 'high bound first'],
      ['cited_by_count', '!>=50', 'negates'],
      ['cited_by_count', '!>50', 'negates'],
      ['cited_by_count', '!<50', 'negates'],
      // Answered on authors, refused on institutions and funders.
      ['awards_count', '!>1', 'negates'],
      ['publication_year', '!2020..', 'negates'],
      ['publication_year', '!..2022', 'negates'],
      ['publication_year', '!2020-', 'negates'],
      ['publication_year', '!-2022', 'negates'],
      ['cited_by_count', '>=1e3', 'plain decimal'],
      ['fwci', '>=.5', 'plain decimal'],
      ['fwci', '>=5.', 'plain decimal'],
      ['publication_year', '>=2020+<=2022', 'cannot AND two comparisons'],
      ['publication_year', '..', 'plain decimal'],
      ['publication_year', '>=', 'plain decimal'],
      ['publication_year', '2020...2022', 'plain decimal'],
      ['publication_year', '5>=3', 'plain decimal'],
      ['publication_year', '">=2020"', 'plain decimal'],
    ])('refuses %s:%s before any request (%s)', async (key, value, why) => {
      routeFetch({});
      const service = await getService();
      const error = await service
        .search({ entityType: 'works', filters: { [key]: value } }, createMockContext())
        .then(
          () => undefined,
          (thrown: unknown) => thrown as { code: number; message: string; data: object },
        );
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_range_in_filter_value', filterKey: key },
      });
      expect(
        error?.message.startsWith(`Filter ${JSON.stringify(key)} value ${JSON.stringify(value)} `),
      ).toBe(true);
      expect(error?.message).toContain(why);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    /**
     * Each refusal states its own cause: only a `+` joining two terms earns the AND clause, and
     * the `+` that signs an exponent (`1e+3`) does not.
     */
    it.each([
      ['cited_by_count', '>=1e3', false],
      ['cited_by_count', '>=1e+3', false],
      ['fwci', '>=.5', false],
      ['fwci', '>=5.', false],
      ['publication_year', '..', false],
      ['publication_year', '>=', false],
      ['publication_year', '2020...2022', false],
      ['publication_year', '5>=3', false],
      ['publication_year', '>=2020+<=2022', true],
      ['publication_year', '2020..2021+2023', true],
      ['publication_year', '2020+>=2021', true],
    ])('refuses %s:%s naming its own cause (AND clause: %s)', async (key, value, ands) => {
      routeFetch({});
      const service = await getService();
      const error = await service
        .search({ entityType: 'works', filters: { [key]: value } }, createMockContext())
        .then(
          () => undefined,
          (thrown: unknown) => thrown as { message: string; data: object },
        );
      expect(error?.data).toMatchObject({ reason: 'invalid_range_in_filter_value' });
      expect(error?.message.includes('one value cannot AND two comparisons')).toBe(ands);
      expect(error?.message.includes('each bound is a plain decimal number')).toBe(!ands);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('names the alternative it refuses inside a "|" value', async () => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'works', filters: { publication_year: '2010|2024..2020' } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining(
          'Filter "publication_year" value "2010|2024..2020" (alternative "2024..2020")',
        ),
        data: { reason: 'invalid_range_in_filter_value' },
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['cited_by_count', '>=1,000', 'comma_in_filter_value'],
      ['publication_year', '>=2020|2010+2011', 'mixed_and_or_in_filter_value'],
    ])('still refuses %s:%s as %s', async (key, value, reason) => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search({ entityType: 'works', filters: { [key]: value } }, createMockContext()),
      ).rejects.toMatchObject({ data: { reason, filterKey: key } });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('rewrites a range on an autocomplete filter', async () => {
      routeFetch({ '/autocomplete/institutions': () => jsonResponse({ results: [] }) });
      const service = await getService();
      await service.autocomplete(
        { entityType: 'institutions', query: 'MIT', filters: { works_count: '>=1000' } },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('filter')).toBe('works_count:1000-');
    });
  });

  /**
   * OpenAlex country fields hold ISO 3166-1 alpha-2 codes and `language` holds ISO 639-1 codes;
   * any other spelling still gets HTTP 200 and matches nothing (or, negated, everything). Each
   * `|`/`+` segment is trimmed and converted where the mapping is certain, a country segment that
   * cannot be a code fails before any request, and everything else is sent as given — the stored
   * values are not clean, so a spelling that matches records today must keep matching.
   */
  describe('country and language filter values (gh #101)', () => {
    const emptyList = () => jsonResponse({ meta: { count: 0, per_page: 25 }, results: [] });

    async function searchWith(entityType: EntityType, filters: Record<string, string>) {
      routeFetch({ [`/${entityType}`]: emptyList });
      const service = await getService();
      await service.search({ entityType, filters }, createMockContext());
      return lastFetchUrl().searchParams.get('filter');
    }

    it.each([
      ['institutions', 'country_code', 'de'],
      ['institutions', 'country_code', 'XK'],
      ['funders', 'country_code', 'EU'],
      ['sources', 'country_code', 'NYU'],
      ['institutions', 'country_code', 'null'],
      ['institutions', 'country_code', '!null'],
      ['institutions', 'country_code', 'DE|'],
      ['institutions', 'country_code', 'https://openalex.org/countries/DE'],
      ['sources', 'country_code', 'countries/DEU'],
      // collections of countries, whose IDs are case-sensitive (gh #189)
      ['works', 'authorships.institutions.country_code', 'col_LV29j8URoX'],
      ['works', 'authorships.countries', '!col_LV29j8URoX'],
      ['works', 'funders.country_code', 'col_LV29j8URoX|col_9efrGJ3bc9'],
      ['authors', 'last_known_institutions.country_code', 'col_LV29j8URoX|GB'],
      ['institutions', 'country_code', '!GB|col_WrLDEu2hj4'],
      ['sources', 'country_code', 'col_lv29j8urox'],
      ['sources', 'host_organization.country_code', 'col_x'],
      ['awards', 'funder.country_code', 'https://openalex.org/collections/col_LV29j8URoX'],
      // the three keys OpenAlex takes no collection on, which its own 400 says
      ['publishers', 'country_codes', 'col_LV29j8URoX'],
      ['funders', 'country_code', 'col_LV29j8URoX'],
      ['awards', 'recipient_countries.country_code', 'col_LV29j8URoX'],
      ['works', 'language', 'ceb'],
      ['works', 'language', 'zh-cn'],
      ['works', 'language', 'EN-US'],
      ['works', 'language', '中文'],
      ['works', 'language', 'uk'],
      ['works', 'language', 'languages/ENGLISH'],
      ['works', 'language', 'constructor'],
      ['works', 'language', '__proto__'],
      ['works', 'countries_distinct_count', '276'],
      ['institutions', 'type', 'Germany'],
      ['works', 'title.search', 'Germany'],
    ] as const)('sends %s %s %j unchanged', async (entityType, key, value) => {
      expect(await searchWith(entityType, { [key]: value })).toBe(`${key}:${value}`);
    });

    it.each([
      ['institutions', 'country_code', 'DEU', 'DE'],
      ['institutions', 'country_code', 'deu', 'DE'],
      ['institutions', 'country_code', '276', 'DE'],
      ['institutions', 'country_code', 'Germany', 'DE'],
      ['institutions', 'country_code', 'GERMANY', 'DE'],
      ['institutions', 'country_code', 'United States', 'US'],
      ['institutions', 'country_code', 'South Korea', 'KR'],
      ['institutions', 'country_code', 'Türkiye', 'TR'],
      ['institutions', 'country_code', 'UK', 'GB'],
      ['institutions', 'country_code', 'uk', 'GB'],
      ['institutions', 'country_code', 'Uk', 'GB'],
      ['institutions', 'country_code', '!DEU', '!DE'],
      ['institutions', 'country_code', 'DEU|FRA', 'DE|FR'],
      ['institutions', 'country_code', 'DE| FR', 'DE|FR'],
      ['institutions', 'country_code', ' DE ', 'DE'],
      // a collection ID keeps its case beside a code that is converted (gh #189)
      ['institutions', 'country_code', 'col_LV29j8URoX|GBR', 'col_LV29j8URoX|GB'],
      ['institutions', 'country_code', '! col_LV29j8URoX | UK ', '!col_LV29j8URoX|GB'],
      ['institutions', 'country_code', 'South Korea|col_iHPNsaFk5D', 'KR|col_iHPNsaFk5D'],
      ['institutions', 'country-code', 'Colombia|col_WzKmMjhM92', 'CO|col_WzKmMjhM92'],
      ['institutions', 'country_code', 'COL', 'CO'],
      ['institutions', 'country_code', 'col', 'CO'],
      ['institutions', 'country_code', '!null|DEU', '!null|DE'],
      ['institutions', 'country-code', 'DEU', 'DE'],
      ['works', 'authorships.institutions.country_code', 'USA', 'US'],
      ['works', 'authorships.countries', 'DEU', 'DE'],
      ['works', 'institutions.country_code', 'uk', 'GB'],
      ['authors', 'last_known_institutions.country_code', 'FRA', 'FR'],
      ['publishers', 'country_codes', 'usa', 'US'],
      ['works', 'language', 'eng', 'en'],
      ['works', 'language', 'ENG', 'en'],
      ['works', 'language', 'ger', 'de'],
      ['works', 'language', 'deu', 'de'],
      ['works', 'language', 'English', 'en'],
      ['works', 'language', 'english', 'en'],
      ['works', 'language', 'Castilian', 'es'],
      ['works', 'language', 'Cebuano', 'ceb'],
      ['works', 'language', '!English', '!en'],
      ['works', 'language', 'eng| fre', 'en|fr'],
    ] as const)('sends %s %s %j as %j', async (entityType, key, value, sent) => {
      expect(await searchWith(entityType, { [key]: value })).toBe(`${key}:${sent}`);
    });

    /**
     * A multi-word English name is one segment, so a `|` beside it ORs whole names: the space
     * inside `South Korea` is part of the name, never an AND to lose.
     */
    it.each([
      ['institutions', 'country_code', 'South Korea|Japan', 'KR|JP'],
      ['institutions', 'country_code', 'United States|DE', 'US|DE'],
      ['institutions', 'country_code', '!South Korea|New Zealand', '!KR|NZ'],
      ['institutions', 'country_code', 'South Africa | Saudi Arabia', 'ZA|SA'],
      ['institutions', 'country-code', 'United Kingdom|United States', 'GB|US'],
      ['works', 'authorships.institutions.country_code', 'south korea|null', 'KR|null'],
      ['works', 'language', 'Scottish Gaelic|English', 'gd|en'],
      ['works', 'language', '!Central Khmer|Haitian Creole', '!km|ht'],
    ] as const)(
      'sends the multi-word names in %s %s %j as %j',
      async (entityType, key, value, sent) => {
        expect(await searchWith(entityType, { [key]: value })).toBe(`${key}:${sent}`);
      },
    );

    /**
     * The names OpenAlex itself displays for country groups (`key_display_name` on a country
     * `group_by`) where they differ from every ISO name, so a name copied from an OpenAlex facet
     * converts like an ISO one.
     */
    it.each([
      ['Bosnia & Herzegovina', 'BA'],
      ['British Virgin Islands', 'VG'],
      ['Brunei', 'BN'],
      ['Caribbean Netherlands', 'BQ'],
      ['Dominican Rep.', 'DO'],
      ['DR Congo', 'CD'],
      ['Falkland Islands', 'FK'],
      ['Ivory Coast', 'CI'],
      ['Kosovo', 'XK'],
      ['Micronesia', 'FM'],
      ['Northern Mariana Is.', 'MP'],
      ['Palestine', 'PS'],
      ['Russia', 'RU'],
      ['Saint Martin', 'MF'],
      ['São Tomé & Príncipe', 'ST'],
      ['Sint Maarten', 'SX'],
      ['South Georgia & South Sandwich Is.', 'GS'],
      ['St. Kitts & Nevis', 'KN'],
      ['St. Vincent & Grenadines', 'VC'],
      ['Trinidad & Tobago', 'TT'],
      ['Turkey', 'TR'],
      ['Turks & Caicos Islands', 'TC'],
      ['US Virgin Islands', 'VI'],
      ['Vatican City', 'VA'],
    ])('converts the OpenAlex country name %j to %s', async (name, code) => {
      expect(
        await searchWith('works', { 'authorships.institutions.country_code': name.toLowerCase() }),
      ).toBe(`authorships.institutions.country_code:${code}`);
      expect(await searchWith('institutions', { country_code: `!${name}` })).toBe(
        `country_code:!${code}`,
      );
    });

    /** A converted `+` segment still reaches OpenAlex as the AND it spells (gh #107). */
    it.each([
      ['DEU+FRA', 'filter=authorships.institutions.country_code%3ADE+FR'],
      ['!DEU+!FRA', 'filter=authorships.institutions.country_code%3A%21DE+%21FR'],
      ['Germany + United States', 'filter=authorships.institutions.country_code%3ADE+US'],
      ['South Korea+Japan', 'filter=authorships.institutions.country_code%3AKR+JP'],
    ])('sends %j as an AND of alpha-2 codes', async (value, wire) => {
      routeFetch({ '/works': emptyList });
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { 'authorships.institutions.country_code': value } },
        createMockContext(),
      );
      const pair = lastFetchUrl()
        .search.slice(1)
        .split('&')
        .find((p) => p.startsWith('filter='));
      expect(pair).toBe(wire);
    });

    it.each([
      'Germanyy',
      '999',
      'NULL',
      'unknown',
      'Narnia',
      'DE|Germanyy',
      '!Narnia',
      'DEU+Narnia',
      'toString',
      '__proto__',
      'DE US|FR',
      'South Koreaa|Japan',
      'Narnia Land|DE',
      // near a collection ID, and refused by OpenAlex as no country code too (gh #189)
      'COL_LV29j8URoX',
      'Col_LV29j8URoX',
      'col_',
      'col_LV29-8URoX',
      'col_LV29j8URoX_1',
      'col_LV29j8URoé',
      'xcol_LV29j8URoX',
      'col_LV29j8URoX US',
      '"col_LV29j8URoX"',
      'col_LV29j8URoX|Narnia',
    ])('fails country segment %j as invalid_country_code before any request', async (value) => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'institutions', filters: { type: 'education', country_code: value } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringMatching(/"country_code".*ISO 3166-1 alpha-2/),
        data: { reason: 'invalid_country_code', filterKey: 'country_code' },
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('says a collection ID is taken, and on which keys it is not (gh #189)', async () => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'institutions', filters: { country_code: 'COL_LV29j8URoX' } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        message:
          'Filter "country_code" value "COL_LV29j8URoX" is not a country code. Country filters take ISO 3166-1 alpha-2 codes such as "DE"; an alpha-3 code ("DEU"), a numeric code ("276"), or an English country name ("Germany") is converted to one, and "null" matches records with no country. The ID of an OpenAlex collection of countries, its case kept ("col_LV29j8URoX" is the EU27), matches any country in it, except on publishers `country_codes`, funders `country_code`, and awards `recipient_countries.country_code`.',
      });
    });

    it('names the segment it rejected, not the whole value', async () => {
      routeFetch({});
      const service = await getService();
      const failure = service.search(
        { entityType: 'institutions', filters: { country_code: 'DEU|Narnia' } },
        createMockContext(),
      );
      await expect(failure).rejects.toMatchObject({
        message: expect.stringContaining('"Narnia"'),
        data: { segment: 'Narnia' },
      });
    });

    /**
     * A space is no operator on a country key — a segment is one code or one name — so a `|`
     * beside it changes nothing: `DE US|FR` fails the way `DE US` does, naming that segment, and
     * the message says how codes are joined.
     */
    it.each(['DE US', 'DE US|FR'])('refuses %j for its segment "DE US"', async (value) => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'institutions', filters: { country_code: value } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        message: expect.stringMatching(
          /value "DE US" is not a country code\..* A space is part of a country name \("South Korea"\), never a separator: join codes with "\|" for OR or "\+" for AND\.$/,
        ),
        data: { reason: 'invalid_country_code', filterKey: 'country_code', segment: 'DE US' },
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('adds no separator advice for a segment without a space', async () => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'institutions', filters: { country_code: 'DE|Germanyy' } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        message: expect.not.stringContaining('separator'),
        data: { reason: 'invalid_country_code', segment: 'Germanyy' },
      });
    });

    it('keeps the comma pre-flight ahead of the country check', async () => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'institutions', filters: { country_code: 'Germany,France' } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ data: { reason: 'comma_in_filter_value' } });
    });

    it('converts the values analyze() sends', async () => {
      routeFetch({ '/works': () => jsonResponse({ meta: { count: 0 }, group_by: [] }) });
      const service = await getService();
      await service.analyze(
        {
          entityType: 'works',
          groupBy: 'is_oa',
          filters: { 'authorships.institutions.country_code': 'USA', language: 'English' },
        },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('filter')).toBe(
        'authorships.institutions.country_code:US,language:en',
      );
    });

    it('converts the values autocomplete() sends, and rejects there before any request', async () => {
      routeFetch({ '/autocomplete/institutions': () => jsonResponse({ results: [] }) });
      const service = await getService();
      await service.autocomplete(
        { entityType: 'institutions', query: 'technische', filters: { country_code: 'DEU' } },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('filter')).toBe('country_code:DE');

      vi.mocked(globalThis.fetch).mockClear();
      await expect(
        service.autocomplete(
          { entityType: 'institutions', query: 'technische', filters: { country_code: '999' } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ data: { reason: 'invalid_country_code' } });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('carries the invalid_country_code recovery from the calling contract', async () => {
      routeFetch({});
      const recovery =
        'Pass an ISO 3166-1 alpha-2 code such as DE, or null for records with no country.';
      const error = await failThroughContract(
        [
          {
            reason: 'invalid_country_code',
            code: JsonRpcErrorCode.ValidationError,
            when: 'A country filter segment cannot be a country code.',
            recovery,
          },
        ],
        async (ctx) => {
          const service = await getService();
          await service.search(
            { entityType: 'institutions', filters: { country_code: 'Narnia' } },
            ctx,
          );
        },
      );
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_country_code', recovery: { hint: recovery } },
      });
    });
  });

  /**
   * OpenAlex matches an ORCID, ROR, or PubMed filter value against the one URL it stores, so any
   * other spelling of that URL gets HTTP 200 and matches nothing; a `doi` OR list does the same,
   * while a lone `doi` is read in any spelling. Each URL goes out in the spelling that matches, and
   * everything that already matches goes out as written. (gh #172)
   */
  describe('identifier URLs in filter values (gh #172)', () => {
    async function searchWith(entityType: EntityType, filters: Record<string, string>) {
      routeFetch({
        [`/${entityType}`]: () => jsonResponse({ meta: { count: 0, per_page: 25 }, results: [] }),
      });
      const service = await getService();
      await service.search({ entityType, filters }, createMockContext());
      // The raw `filter=` pair, so a literal `+` (`%2B`) and the AND a raw `+` spells stay apart.
      const pair = lastFetchUrl()
        .search.slice(1)
        .split('&')
        .find((param) => param.startsWith('filter='));
      return decodeURIComponent((pair ?? '').slice('filter='.length).replaceAll('+', ' AND '));
    }

    const ORCID = 'https://orcid.org/0000-0002-1825-0097';
    const ROR = 'https://ror.org/021nxhr62';

    it.each([
      ['works', 'author.orcid', 'http://orcid.org/0000-0002-1825-0097', ORCID],
      ['works', 'authorships.author.orcid', 'http://orcid.org/0000-0002-1825-0097', ORCID],
      ['works', 'authorships.raw_orcid', 'orcid.org/0000-0002-1825-0097', ORCID],
      ['works', 'authorships.raw-orcid', 'orcid.org/0000-0002-1825-0097', ORCID],
      ['authors', 'orcid', 'HTTPS://ORCID.ORG/0000-0002-1825-0097', ORCID],
      ['works', 'authorships.institutions.ror', 'http://ror.org/021nxhr62', ROR],
      ['works', 'institutions.ror', 'https://ror.org/021nxhr62/', ROR],
      ['authors', 'affiliations.institution.ror', 'https://www.ror.org/021nxhr62', ROR],
      ['authors', 'last_known_institutions.ror', 'ror.org/021nxhr62', ROR],
      ['institutions', 'ror', 'http://ror.org/021nxhr62', ROR],
      ['publishers', 'ids.ror', 'http://ror.org/021nxhr62', ROR],
      ['funders', 'ids.ror', 'http://ror.org/021nxhr62?a=b', ROR],
      ['awards', 'recipients.ror', 'http://ror.org/021nxhr62', ROR],
      [
        'works',
        'pmid',
        'http://pubmed.ncbi.nlm.nih.gov/21491125/',
        'https://pubmed.ncbi.nlm.nih.gov/21491125',
      ],
      [
        'works',
        'ids.pmid',
        'https://www.ncbi.nlm.nih.gov/pubmed/21491125',
        'https://pubmed.ncbi.nlm.nih.gov/21491125',
      ],
      ['works', 'doi_starts_with', 'http://doi.org/10.1038/nature1237', '10.1038/nature1237'],
      ['works', 'doi_starts_with', 'https://doi.org/10.1038', '10.1038'],
      ['works', 'doi-starts-with', 'https://doi.org/10.5281/ZENODO', '10.5281/zenodo'],
    ] as const)('sends %s %s %s as %s', async (entityType, key, value, sent) => {
      expect(await searchWith(entityType, { [key]: value })).toBe(`${key}:${sent}`);
    });

    it.each([
      [
        'OR, one segment already canonical',
        'ror',
        'https://ror.org/021nxhr62|http://ror.org/00hx57361',
        'https://ror.org/021nxhr62|https://ror.org/00hx57361',
      ],
      [
        'OR with a bare ID',
        'ror',
        '00hx57361|http://ror.org/021nxhr62',
        'https://ror.org/00hx57361|https://ror.org/021nxhr62',
      ],
      ['NOT', 'ror', '!http://ror.org/021nxhr62', '!https://ror.org/021nxhr62'],
      [
        'NOT in each OR segment',
        'ror',
        '!http://ror.org/021nxhr62|!null',
        '!https://ror.org/021nxhr62|!null',
      ],
      [
        'AND as a "+"',
        'ror',
        'http://ror.org/021nxhr62+!http://ror.org/00hx57361',
        'https://ror.org/021nxhr62 AND !https://ror.org/00hx57361',
      ],
      [
        'AND as a space',
        'ror',
        'http://ror.org/021nxhr62 http://ror.org/00hx57361',
        'https://ror.org/021nxhr62 AND https://ror.org/00hx57361',
      ],
      ['the caller’s quotes', 'ror', '"http://ror.org/021nxhr62"', '"https://ror.org/021nxhr62"'],
      [
        'a negated OR list in quotes',
        'ror',
        '!"http://ror.org/021nxhr62|http://ror.org/00hx57361"',
        '!"https://ror.org/021nxhr62|https://ror.org/00hx57361"',
      ],
    ])('keeps %s around the URLs it converts', async (_label, key, value, sent) => {
      expect(await searchWith('institutions', { [key]: value })).toBe(`${key}:${sent}`);
    });

    /**
     * OpenAlex compares `last_known_institutions.ror` and `ids.ror` with the whole stored URL, so a
     * bare ID there matches nothing: authors last at Stanford are 0 for `00f54p054` and 72,721 for
     * its URL. `recipients.ror` matches lower case alone (0 for `00F54P054`, 1,498 for `00f54p054`).
     * Every other ROR key answers a bare ID and its URL alike, in lists and negated. (2026-12-29)
     */
    describe('bare ROR IDs (gh #185)', () => {
      const A = 'https://ror.org/00f54p054';
      const B = 'https://ror.org/021nxhr62';

      it.each([
        ['works', 'authorships.institutions.ror'],
        ['works', 'institutions.ror'],
        ['authors', 'affiliations.institution.ror'],
        ['authors', 'last_known_institutions.ror'],
        ['authors', 'last-known-institutions.ror'],
        ['authors', 'ids.ror'],
        ['authors', 'ror'],
        ['institutions', 'ror'],
        ['publishers', 'ids.ror'],
        ['publishers', 'ror'],
        ['funders', 'ids.ror'],
        ['funders', 'ror'],
        ['awards', 'recipients.ror'],
      ] as const)('sends one on %s %s as its URL, negated too', async (entityType, key) => {
        expect(await searchWith(entityType, { [key]: '00f54p054' })).toBe(`${key}:${A}`);
        expect(await searchWith(entityType, { [key]: '!00f54p054' })).toBe(`${key}:!${A}`);
      });

      it.each([
        ['an all-digit ID', '005781934', 'https://ror.org/005781934'],
        ['upper case', '00F54P054', A],
        ['upper case in a URL', 'HTTPS://ROR.ORG/00F54P054/', A],
        ['a "|" list', '00f54p054|021nxhr62', `${A}|${B}`],
        ['a bare ID before a URL', '00f54p054|http://ror.org/021nxhr62', `${A}|${B}`],
        ['a URL before a bare ID', 'ror.org/00f54p054|021NXHR62', `${A}|${B}`],
        ['a spaced list', ' 00f54p054 | 021nxhr62 ', ` AND ${A} AND | AND ${B} AND `],
        ['a "|" list with "!" on the whole', '!00f54p054|021nxhr62', `!${A}|${B}`],
        ['a "|" list with "!" on each', '!00f54p054|!021nxhr62', `!${A}|!${B}`],
        ['a "|" list with "!" on a later item', '00f54p054|!021nxhr62', `${A}|!${B}`],
        ['a "!" with a space after it', '! 00f54p054|021nxhr62', `!${A}|${B}`],
        ['a "+" list', '00f54p054+021nxhr62', `${A} AND ${B}`],
        ['a "+" list with "!" on a later item', '00f54p054+!021nxhr62', `${A} AND !${B}`],
        ['a "+" list mixing forms', `!00f54p054+!${B}`, `!${A} AND !${B}`],
        ['a space for AND', '00f54p054 021nxhr62', `${A} AND ${B}`],
        ['quotes around one ID', '"00f54p054"', `"${A}"`],
        ['quotes around a list', '"00f54p054|021NXHR62"', `"${A}|${B}"`],
        ['quotes around a list mixing forms', `"${A}|021nxhr62"`, `"${A}|${B}"`],
        ['quotes around the first item', '"00f54p054"|021nxhr62', `"${A}"|${B}`],
        ['quotes around the last item', '00f54p054|"021nxhr62"', `${A}|"${B}"`],
        ['"!" before the quotes', '!"00f54p054|021nxhr62"', `!"${A}|${B}"`],
        ['"!" inside the quotes', '"!00f54p054|021nxhr62"', `"!${A}|${B}"`],
        ['null beside an ID', '00f54p054|null', `${A}|null`],
        ['an empty alternative', '00f54p054|', `${A}|`],
        ['a line break', '00f54p054\n021nxhr62', `${A}\n${B}`],
      ])('converts each ID on its own in %s', async (_label, value, sent) => {
        expect(await searchWith('authors', { 'last_known_institutions.ror': value })).toBe(
          `last_known_institutions.ror:${sent}`,
        );
      });

      it.each([
        // nine characters, or nearly, that are no ROR
        ['authors', 'last_known_institutions.ror', '123456789'],
        ['authors', 'last_known_institutions.ror', '00f54p05x'],
        ['authors', 'last_known_institutions.ror', '00i54p054'],
        ['authors', 'last_known_institutions.ror', '00f54p0540'],
        ['authors', 'last_known_institutions.ror', '0f54p054'],
        ['authors', 'last_known_institutions.ror', '00f54p05４'],
        ['authors', 'last_known_institutions.ror', 'x00f54p054'],
        ['authors', 'last_known_institutions.ror', 'null'],
        ['authors', 'last_known_institutions.ror', '!null'],
        ['authors', 'last_known_institutions.ror', 'https://ror.org/search?query=00F54P054'],
        // a ROR's shape on a key that holds none, and the two keys that read every spelling
        ['works', 'biblio.issue', '005781934'],
        ['works', 'ids.pmid', '005781934'],
        ['works', 'pmid', '005781934|7717779'],
        ['works', 'awards.funder_award_id', '005781934'],
        ['works', 'title.search', '00f54p054'],
        ['awards', 'funder.ror', '021NXHR62'],
        ['awards', 'institution_awarded.ror', '00f54p054'],
      ] as const)('sends %s %s %j as given', async (entityType, key, value) => {
        expect(await searchWith(entityType, { [key]: value })).toBe(`${key}:${value}`);
      });

      /**
       * OpenAlex refuses a request line over 8,190 bytes, and a URL takes 24 more of them than the
       * bare ID it stands for. A list that fits bare is still sent, and only the keys whose bare IDs
       * then match nothing are reported.
       */
      describe('in a request with no room for every URL', () => {
        const KEY = 'last_known_institutions.ror';
        const bare = Array.from({ length: 100 }, (_, i) => `0abcde${100 + i}`);
        const list = bare.join('|');
        const urls = bare.map((id) => `https://ror.org/${id}`).join('|');
        const body = { meta: { count: 0, per_page: 25 }, results: [], group_by: [] };

        type Send = (filters: Record<string, string>, text: string) => Promise<object>;
        const senders: [name: string, send: (service: Service) => Send][] = [
          [
            'search',
            (service) => (filters, query) =>
              service.search({ entityType: 'authors', query, filters }, createMockContext()),
          ],
          [
            'analyze',
            (service) => (filters, text) =>
              service.analyze(
                {
                  entityType: 'authors',
                  groupBy: 'has_orcid',
                  filters: { ...filters, 'display_name.search': text },
                },
                createMockContext(),
              ),
          ],
          [
            'autocomplete',
            (service) => (filters, query) =>
              service.autocomplete({ entityType: 'authors', query, filters }, createMockContext()),
          ],
        ];

        async function sender(send: (service: Service) => Send) {
          routeFetch({
            '/authors': () => jsonResponse(body),
            '/autocomplete/authors': () => jsonResponse(body),
          });
          const run = send(await getService());
          return async (filters: Record<string, string>, text: string) => {
            const result = await run(filters, text);
            const url = lastFetchUrl();
            return {
              filter: url.searchParams.get('filter') ?? '',
              length: url.href.length,
              unmatched: (result as { unmatchedRorKeys?: string[] }).unmatchedRorKeys,
            };
          };
        }

        it.each(senders)('%s keeps the URLs up to the last byte that fits', async (_name, send) => {
          const run = await sender(send);
          const { length } = await run({ [KEY]: list }, 'a');
          const room = 8_190 - length;

          const full = await run({ [KEY]: list }, 'a'.repeat(1 + room));
          expect(full.length).toBe(8_190);
          expect(full.filter).toContain(`${KEY}:${urls}`);
          expect(full.unmatched).toBeUndefined();

          const over = await run({ [KEY]: list }, 'a'.repeat(2 + room));
          expect(over.length).toBe(8_191 - 24 * 100);
          expect(over.filter).toContain(`${KEY}:${list}`);
          expect(over.unmatched).toEqual([KEY]);
        });

        it.each(senders)('%s keeps IDs bare first where they match', async (_name, send) => {
          const run = await sender(send);
          const { filter, length, unmatched } = await run(
            { [KEY]: list, 'affiliations.institution.ror': `!${list.toUpperCase()}` },
            'a'.repeat(1_000),
          );
          expect(length).toBeLessThanOrEqual(8_190);
          expect(filter).toContain(`${KEY}:${urls}`);
          expect(filter).toContain(`affiliations.institution.ror:!${list}`);
          expect(unmatched).toBeUndefined();
        });

        it('trims padded text before it leaves an ID to match nothing', async () => {
          const [, send] = senders[0] as (typeof senders)[number];
          const run = await sender(send);
          const { filter, unmatched } = await run(
            { [KEY]: list, display_name: `${'b'.repeat(500)} ` },
            'a'.repeat(3_500),
          );
          expect(filter).toBe(`${KEY}:${urls},display_name:${'b'.repeat(500)}`);
          expect(unmatched).toBeUndefined();
        });

        it('reports each key by the caller’s name for it, and only those that hold a bare ID', async () => {
          const [, send] = senders[0] as (typeof senders)[number];
          const run = await sender(send);
          const { filter, unmatched } = await run(
            { 'last-known-institutions.ror': `!"${list}"`, 'ids.ror': urls, ror: '00F54P054' },
            'a'.repeat(4_000),
          );
          expect(filter).toBe(
            `last-known-institutions.ror:!"${list}",ids.ror:${urls},ror:00f54p054`,
          );
          expect(unmatched).toEqual(['last-known-institutions.ror']);
        });
      });

      it.each([
        ['00f54p054 021nxhr62|005781934', 'mixed_and_or_in_filter_value'],
        ['00f54p054|021nxhr62+005781934', 'mixed_and_or_in_filter_value'],
        ['"00f54p054"|"021nxhr62"', 'quote_in_filter_value'],
        ['"00f54p054', 'unmatched_quote_in_filter_value'],
      ])('refuses %j as it does the same list of URLs', async (value, reason) => {
        const urls = value.replace(/0\w{8}/g, 'https://ror.org/$&');
        for (const given of [value, urls]) {
          await expect(
            searchWith('authors', { 'last_known_institutions.ror': given }),
          ).rejects.toMatchObject({ data: { reason } });
        }
      });
    });

    /** Every one of these is a DOI's own character, so none splits a segment or is cut. */
    it('converts a DOI OR list, SICI DOIs with a "+" whole', async () => {
      const sici = '10.1002/1097-0142(19940801)74:3+<1030::aid-cncr2820741510>3.0.co;2-q';
      expect(
        await searchWith('works', {
          doi: `http://doi.org/${sici}|https://dx.doi.org/10.1136/BMJ.F5137/|10.1038/nature12373`,
        }),
      ).toBe(`doi:https://doi.org/${sici}|https://doi.org/10.1136/BMJ.F5137/|10.1038/nature12373`);
    });

    it.each([
      // already in a spelling OpenAlex matches
      ['works', 'authorships.author.orcid', ORCID],
      ['works', 'authorships.author.orcid', '0000-0002-1825-0097'],
      ['works', 'authorships.institutions.ror', 'https://ror.org/021nxhr62'],
      ['works', 'pmid', '21491125|https://pubmed.ncbi.nlm.nih.gov/7717779'],
      ['works', 'doi', 'https://doi.org/10.1038/NATURE12373|10.1136/bmj.f5137'],
      ['works', 'doi', 'http://doi.org/10.1038/nature12373'],
      ['works', 'doi', '!https://dx.doi.org/10.1038/nature12373'],
      ['works', 'doi', '"http://doi.org/10.1038/nature12373"'],
      ['works', 'pmcid', 'http://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/?report=reader'],
      ['funders', 'ids.doi', 'http://doi.org/10.13039/100000001|https://dx.doi.org/10.13039/2'],
      ['awards', 'funder.doi', 'http://doi.org/10.13039/100000001'],
      ['awards', 'funder.ror', 'http://ror.org/021nxhr62'],
      ['awards', 'institution_awarded.ror', 'HTTPS://WWW.ROR.ORG/02e2c7k09/'],
      ['awards', 'lead_investigator.orcid', 'http://orcid.org/0000-0002-6595-1478'],
      // no identifier URL of the key's own kind
      ['institutions', 'ror', 'null'],
      ['institutions', 'ror', 'http://orcid.org/0000-0002-1825-0097'],
      ['institutions', 'ror', 'http://ror.org.example/021nxhr62'],
      ['institutions', 'ror', 'https://example.com/?u=http://ror.org/021nxhr62'],
      // text and stored URLs, which match as written
      ['works', 'title.search', 'http://doi.org/10.1038/nature12373|b'],
      ['works', 'primary_location.landing_page_url', 'http://doi.org/10.1038/a|http://doi.org/b'],
    ] as const)('sends %s %s %s as written', async (entityType, key, value) => {
      expect(await searchWith(entityType, { [key]: value })).toBe(`${key}:${value}`);
    });

    /**
     * Every ORCID, ROR, DOI, PubMed, and Wikidata key the catalog lists is rewritten but these,
     * whose values go out as written: each matched every spelling when probed live, but works
     * `awards.doi`, which no work carries a value under. A new key ending in one of these names
     * fails here until it is probed.
     */
    it('rewrites every identifier key in the catalog but the ones that read any spelling', async () => {
      const { buildFilterString } = await import('@/services/openalex/openalex-service.js');
      const { getFieldCatalog } = await import('@/services/openalex/field-catalog.js');
      const urls: Record<string, string> = {
        doi: 'http://doi.org/10.1038/a|http://doi.org/10.1038/b',
        doi_starts_with: 'http://doi.org/10.1038/a',
        orcid: 'http://orcid.org/0000-0002-1825-0097',
        raw_orcid: 'http://orcid.org/0000-0002-1825-0097',
        ror: 'http://ror.org/021nxhr62',
        pmid: 'http://pubmed.ncbi.nlm.nih.gov/21491125',
        pmcid: 'http://pmc.ncbi.nlm.nih.gov/articles/PMC1234567',
        wikidata: 'Q42',
      };
      const asWritten = Object.entries(getFieldCatalog()).flatMap(([entityType, { filter }]) =>
        filter.flatMap((key) => {
          const value = urls[key.slice(key.lastIndexOf('.') + 1)];
          if (value === undefined) return [];
          return buildFilterString([[key, value]]) === `${key}:${value}`
            ? [`${entityType} ${key}`]
            : [];
        }),
      );
      expect(asWritten.sort()).toEqual([
        'awards funder.doi',
        'awards funder.ror',
        'awards institution_awarded.ror',
        'awards lead_investigator.orcid',
        'funders ids.doi',
        'works awards.doi',
        'works ids.pmcid',
        'works pmcid',
      ]);
    });

    /**
     * `doi_starts_with` reads one prefix. Every count is OpenAlex's own (2026-12-15): of 299,829,600
     * works, `10.1038` matches 1,824,999 and `10.1126` 393,919. A lone `!10.1038` matches nothing,
     * while `!10.1038|10.1038` returns the other 298,004,601 and `!10.1038|10.1126` the 297,610,682
     * under neither. `10.5281/ZENODO` matches nothing and `10.5281/zenodo` 2,878,547.
     */
    describe('doi_starts_with prefixes (gh #179)', () => {
      it.each([
        ['!10.1038', '!10.1038|10.1038'],
        ['! 10.1038', '!10.1038|10.1038'],
        [' !10.1038 ', '!10.1038|10.1038'],
        ['"!10.1038"', '!10.1038|10.1038'],
        ['!"10.1038"', '!10.1038|10.1038'],
        ['!https://doi.org/10.5281/ZENODO', '!10.5281/zenodo|10.5281/zenodo'],
        ['10.5281/ZENODO', '10.5281/zenodo'],
        ['"10.1371/JOURNAL"', '"10.1371/journal"'],
        // read as OpenAlex reads them already
        ['!10.1038|10.1126', '!10.1038|10.1126'],
        ['!null|10.1038', '!null|10.1038'],
        ['null', 'null'],
        ['!null', '!null'],
        ['!', '!'],
        // an empty or repeated alternative leaves one prefix: 0.11.5 answered `null|` as `null`
        ['null|', 'null'],
        ['10.1038|', '10.1038'],
        ['10.1038 | 10.1038', '10.1038'],
        ['!10.1038|', '!10.1038|10.1038'],
        ['"!10.1038"|', '!10.1038|10.1038'],
      ])('sends %j as %s', async (value, sent) => {
        expect(await searchWith('works', { doi_starts_with: value })).toBe(
          `doi_starts_with:${sent}`,
        );
      });

      it.each([
        '10.1038|10.1126',
        '"10.1038|10.1126"',
        'https://doi.org/10.1038|10.1126',
        '10.1038/nature12373|10.7717/peerj.4375',
        'null|10.1038',
      ])('refuses the list %j before any request', async (value) => {
        routeFetch({});
        const service = await getService();
        await expect(
          service.search(
            { entityType: 'works', filters: { doi_starts_with: value } },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining('one call per prefix'),
          data: { reason: 'doi_prefix_list_in_filter_value', filterKey: 'doi_starts_with' },
        });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });
    });

    it('refuses a stray quote in a negated prefix, which pairs up once the prefix is sent twice', async () => {
      for (const value of ['!10.1038"', '!"10.1038', '"!10.1038']) {
        await expect(searchWith('works', { doi_starts_with: value })).rejects.toMatchObject({
          data: { reason: 'unmatched_quote_in_filter_value', filterKey: 'doi_starts_with' },
        });
      }
    });

    /** PubMed's page URL carries the search it was opened from, whose words are no operator. */
    describe('a PubMed URL with a search in it (gh #182)', () => {
      const article = (pmid: number) => `https://pubmed.ncbi.nlm.nih.gov/${pmid}`;
      const opened = (pmid: number) => `${article(pmid)}/?term=covid+19 vaccine`;

      it.each([
        ['pmid', opened(33301246), article(33301246)],
        ['ids.pmid', `!${opened(33301246)}`, `!${article(33301246)}`],
        ['pmid', `${opened(33301246)}|7717779`, `${article(33301246)}|7717779`],
        ['pmid', `"${opened(33301246)}"|7717779`, `"${article(33301246)}"|7717779`],
        ['pmid', `${opened(33301246)} ${article(5)}`, `${article(33301246)} AND ${article(5)}`],
        // a PMID on the next line is a second value, not the search's text
        ['pmid', `${opened(33301246)}\n7717779`, `${article(33301246)}\n7717779`],
        // so is one after a "+" with whitespace beside it, which no copied URL holds
        ['pmid', `!${opened(33301246)} + 7717779`, `!${article(33301246)} AND  AND  AND 7717779`],
        ['pmid', `${opened(33301246)} PMID:7717779`, `${article(33301246)} AND PMID:7717779`],
        [
          'pmid',
          `${opened(33301246)} OR ${article(5)}`,
          `${article(33301246)} AND OR AND ${article(5)}`,
        ],
        ['pmid', `!${article(33301246)}/#abstract+!7717779`, `!${article(33301246)} AND !7717779`],
        // a number after a "#" is no word of a search
        ['pmid', `!${article(33301246)}/#abstract+7717779`, `!${article(33301246)} AND 7717779`],
        ['pmid', `!${opened(33301246)}#abstract+7717779`, `!${article(33301246)} AND 7717779`],
        [
          'pmid',
          `${opened(33301246)}+!"${article(5)}"`,
          `${article(33301246)} AND !"${article(5)}"`,
        ],
        ['pmid', `${article(33301246)}/?term=covid+AND+12345678+vaccine`, article(33301246)],
        // no "?" or "#", so the word after it is a value to AND
        ['pmid', `${article(33301246)} 5`, `${article(33301246)} AND 5`],
      ])('sends %s %j as %s', async (key, value, sent) => {
        expect(await searchWith('works', { [key]: value })).toBe(`${key}:${sent}`);
      });
    });

    /** OpenAlex finds 1 work for `PMID:33264556` and 0 for the same with the space (2026-12-28). */
    it.each([
      ['pmid', 'PMID: 33264556', 'PMID:33264556'],
      ['ids.pmid', '!pmid:  33264556', '!pmid:33264556'],
      ['pmid', 'PMID: 33264556|PMID: 7717779', 'PMID:33264556|PMID:7717779'],
      ['pmid', 'PMID: 33264556 PMID: 7717779', 'PMID:33264556 AND PMID:7717779'],
      // no number for the prefix to hold
      ['pmid', 'PMID: null', 'PMID: AND null'],
    ])('reads the space PubMed prints in a PMID: %s %j as %s', async (key, value, sent) => {
      expect(await searchWith('works', { [key]: value })).toBe(`${key}:${sent}`);
    });

    /**
     * The four spellings funders and publishers store a Wikidata URL in, counted over every record
     * (2026-12-15): `www…/entity/` 26,122, `www…/wiki/` 3,866, `wikidata.org/entity/` 261, and
     * `wikidata.org/wiki/` with no scheme 1. A filter matches the record's own spelling alone.
     */
    describe('Wikidata IDs (gh #178)', () => {
      const spellings = (id: string) =>
        [
          `https://www.wikidata.org/entity/${id}`,
          `https://www.wikidata.org/wiki/${id}`,
          `https://wikidata.org/entity/${id}`,
          `wikidata.org/wiki/${id}`,
        ].join('|');
      const items = (count: number, write: (id: string) => string) =>
        Array.from({ length: count }, (_, index) => write(`Q${index + 1}`)).join('|');
      const asStored = (id: string) => `https://www.wikidata.org/entity/${id}`;
      const page = (id: string) => `https://www.wikidata.org/wiki/${id}`;

      it.each([
        ['funders', 'ids.wikidata', 'Q390551', spellings('Q390551')],
        ['funders', 'wikidata', 'q390551', spellings('Q390551')],
        ['publishers', 'ids.wikidata', 'http://wikidata.org/wiki/Q746413/', spellings('Q746413')],
        ['publishers', 'wikidata', 'https://m.wikidata.org/wiki/Q746413?x=1', spellings('Q746413')],
        ['funders', 'ids.wikidata', asStored('Q390551'), spellings('Q390551')],
        ['funders', 'ids.wikidata', '!Q390551', `!${spellings('Q390551')}`],
        ['funders', 'ids.wikidata', '"!Q390551"', `!${spellings('Q390551')}`],
        ['funders', 'ids.wikidata', 'Q1 | Q2', `${spellings('Q1')}|${spellings('Q2')}`],
        ['funders', 'ids.wikidata', '!Q1|!Q2', `!${spellings('Q1')}|${spellings('Q2')}`],
        ['funders', 'ids.wikidata', 'Q1|null', `${spellings('Q1')}|null`],
        ['funders', 'ids.wikidata', `Q1|${asStored('Q1')}`, spellings('Q1')],
        ['funders', 'ids.wikidata', items(25, (id) => id), items(25, spellings)],
        // works concepts store one spelling, and a work can hold several
        ['works', 'concepts.wikidata', 'Q21198', 'https://www.wikidata.org/wiki/Q21198'],
        [
          'works',
          'concepts.wikidata',
          '!https://www.wikidata.org/entity/Q21198|Q11862829',
          '!https://www.wikidata.org/wiki/Q21198|https://www.wikidata.org/wiki/Q11862829',
        ],
        [
          'works',
          'concepts.wikidata',
          'Q21198+Q11862829',
          'https://www.wikidata.org/wiki/Q21198 AND https://www.wikidata.org/wiki/Q11862829',
        ],
        // a pasted column is no AND: OpenAlex reads only a space as one (gh #182)
        ['works', 'concepts.wikidata', 'Q1\nQ2', `${page('Q1')}\n${page('Q2')}`],
        ['works', 'concepts.wikidata', 'Q1\t!Q2', `${page('Q1')}\t!${page('Q2')}`],
        // nothing to rewrite
        ['funders', 'ids.wikidata', 'null', 'null'],
        ['funders', 'ids.wikidata', '!null', '!null'],
        ['funders', 'ids.wikidata', 'Q39x', 'Q39x'],
        [
          'funders',
          'ids.wikidata',
          'https://wikidata.org.example/Q1',
          'https://wikidata.org.example/Q1',
        ],
        // a record holds one URL, so an AND of two matches nothing in any spelling
        ['funders', 'ids.wikidata', 'Q1+Q2', 'Q1 AND Q2'],
        // an empty alternative adds nothing, as OpenAlex reads it (gh #182)
        ['funders', 'ids.wikidata', `${items(25, (id) => id)}|`, items(25, spellings)],
        ['publishers', 'wikidata', '|Q1||Q2| ', `${spellings('Q1')}|${spellings('Q2')}`],
        ['funders', 'ids.wikidata', '|!Q1', `!${spellings('Q1')}`],
        // a quoted item is the ID inside it, wherever the quotes and the "!" sit (gh #182)
        ['funders', 'ids.wikidata', '"Q1"|Q2', `${spellings('Q1')}|${spellings('Q2')}`],
        ['funders', 'ids.wikidata', '"Q1"|"Q2"', `${spellings('Q1')}|${spellings('Q2')}`],
        ['funders', 'ids.wikidata', '!"Q1"|"Q2"', `!${spellings('Q1')}|${spellings('Q2')}`],
        ['funders', 'ids.wikidata', '"!Q1"|Q2', `!${spellings('Q1')}|${spellings('Q2')}`],
        ['funders', 'ids.wikidata', '"Q1|Q2"|"null"', `${spellings('Q1')}|${spellings('Q2')}|null`],
        // a "!" negates the ID after it across a quote, and a second "!" adds nothing (gh #182)
        ['works', 'concepts.wikidata', 'Q1+!"Q2"', `${page('Q1')} AND !${page('Q2')}`],
        ['works', 'concepts.wikidata', '"Q1" ! "Q2"', `${page('Q1')} AND !${page('Q2')}`],
        [
          'works',
          'concepts.wikidata',
          `${page('Q1')}#See also+!"Q2"`,
          `${page('Q1')} AND !${page('Q2')}`,
        ],
        ['works', 'concepts.wikidata', '!!Q1', `!${page('Q1')}`],
        ['funders', 'ids.wikidata', '!!Q1|Q2', `!${spellings('Q1')}|${spellings('Q2')}`],
        ['publishers', 'wikidata', '!"!Q1"', `!${spellings('Q1')}`],
        // a URL is read up to its "#" or "?", whatever follows (gh #182)
        ['funders', 'ids.wikidata', `${page('Q1')}#See also`, spellings('Q1')],
        ['funders', 'ids.wikidata', `!${page('Q1')}#See also`, `!${spellings('Q1')}`],
        [
          'funders',
          'ids.wikidata',
          `"${page('Q1')}#See also"|Q2`,
          `${spellings('Q1')}|${spellings('Q2')}`,
        ],
        [
          'publishers',
          'wikidata',
          `${page('Q1')}?search=a+b|Q2`,
          `${spellings('Q1')}|${spellings('Q2')}`,
        ],
        ['works', 'concepts.wikidata', `${page('Q1')}#See also`, page('Q1')],
        [
          'works',
          'concepts.wikidata',
          `${page('Q1')}#See also|"Q2"|`,
          `${page('Q1')}|${page('Q2')}`,
        ],
        // the next ID after that is one to AND, not the URL's text
        [
          'works',
          'concepts.wikidata',
          `${page('Q1')}#See also+Q2`,
          `${page('Q1')} AND ${page('Q2')}`,
        ],
        ['works', 'concepts.wikidata', 'Q1 !Q2', `${page('Q1')} AND !${page('Q2')}`],
        // nor is a word that joins the two, an ID in a form no key reads, or text past a quote
        [
          'works',
          'concepts.wikidata',
          `${page('Q1')}?a=b OR ${page('Q2')}`,
          `${page('Q1')} AND OR AND ${page('Q2')}`,
        ],
        [
          'works',
          'concepts.wikidata',
          `${page('Q1')}?a=b not Q2`,
          `${page('Q1')} AND not AND ${page('Q2')}`,
        ],
        ['works', 'concepts.wikidata', `${page('Q1')}?a=b+wd:Q2`, `${page('Q1')} AND wd:Q2`],
        [
          'works',
          'concepts.wikidata',
          `"${page('Q1')}#See also" Narnia`,
          `${page('Q1')} AND Narnia`,
        ],
        [
          'funders',
          'ids.wikidata',
          `${page('Q1')}#See also ${page('Q2')}`,
          `${page('Q1')}#See AND also AND ${page('Q2')}`,
        ],
        // words after a bare ID are no part of it
        ['funders', 'ids.wikidata', 'Q1 See also', 'Q1 AND See AND also'],
        // OpenAlex itself refuses a "!" after an alternative without one
        ['funders', 'ids.wikidata', 'Q1|!Q2', `${spellings('Q1')}|!Q2`],
      ] as const)('on %s, sends %s %j as %s', async (entityType, key, value, sent) => {
        expect(await searchWith(entityType, { [key]: value })).toBe(`${key}:${sent}`);
      });

      /** OpenAlex refuses more than 100 `|` values, so 25 IDs are the most four spellings fit. */
      it.each([
        [26, asStored],
        [100, (id: string) => page(id.toLowerCase())],
      ])(
        'sends %i IDs already spelled as OpenAlex stores them as written',
        async (count, write) => {
          const value = items(count, write);
          expect(await searchWith('funders', { 'ids.wikidata': value })).toBe(
            `ids.wikidata:${value}`,
          );
        },
      );

      it('refuses a line break between two IDs of a list, which "|" would drop (gh #182)', async () => {
        await expect(
          searchWith('works', { 'concepts.wikidata': 'Q1\nQ2|Q3' }),
        ).rejects.toMatchObject({ data: { reason: 'mixed_and_or_in_filter_value' } });
      });

      /** OpenAlex refuses this list by name; without the `!` it would match the record excluded. */
      it('keeps a "!" past the first of a long list of stored URLs (gh #182)', async () => {
        const value = `${items(26, asStored)}|!${asStored('Q99')}`;
        expect(await searchWith('funders', { 'ids.wikidata': value })).toBe(
          `ids.wikidata:${value}`,
        );
      });

      it('sends a long list of stored URLs without the quotes around each (gh #182)', async () => {
        const quoted = `!${items(26, (id) => `"${page(id)}"`)}`;
        expect(await searchWith('funders', { 'ids.wikidata': quoted })).toBe(
          `ids.wikidata:!${items(26, page)}`,
        );
      });

      it.each([
        ['bare IDs', items(26, (id) => id)],
        ['one bare ID among stored URLs', `${items(25, asStored)}|Q26`],
        ['page URLs with a fragment', items(26, (id) => `${page(id)}#See also`)],
      ])('refuses 26 IDs with %s before any request', async (_label, value) => {
        routeFetch({});
        const service = await getService();
        await expect(
          service.search(
            { entityType: 'funders', filters: { 'ids.wikidata': value } },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringMatching(/lists 26 Wikidata IDs.*takes at most 25 IDs/),
          data: { reason: 'too_many_wikidata_ids', filterKey: 'ids.wikidata' },
        });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });

      it('counts the other alternatives of the list against the IDs a call holds', async () => {
        const ids = (count: number) => `null|${items(count, (id) => id)}`;
        await expect(searchWith('funders', { 'ids.wikidata': ids(25) })).rejects.toMatchObject({
          message: expect.stringMatching(/lists 25 Wikidata IDs.*takes at most 24 IDs/),
          data: {
            reason: 'too_many_wikidata_ids',
            recovery: { hint: expect.stringContaining('at most 24 IDs') },
          },
        });
        expect((await searchWith('funders', { 'ids.wikidata': ids(24) }))?.split('|')).toHaveLength(
          97,
        );
        const others = Array.from({ length: 101 }, (_, i) => `not-an-id-${i}`).join('|');
        await expect(
          searchWith('funders', { 'ids.wikidata': `${others}|Q1` }),
        ).rejects.toMatchObject({ message: expect.stringMatching(/takes at most 0 IDs/) });
      });

      /** Separate calls each leave out their own IDs alone, so together they exclude nothing. */
      it('does not say to split a negated list across calls', async () => {
        await expect(
          searchWith('funders', { 'ids.wikidata': `!${items(26, (id) => id)}` }),
        ).rejects.toMatchObject({
          data: {
            reason: 'too_many_wikidata_ids',
            recovery: { hint: expect.stringMatching(/`wikidata` and `ids\.wikidata`/) },
          },
        });
      });

      it('names a way to exclude more IDs than both keys hold (gh #182)', async () => {
        await expect(
          searchWith('funders', { 'ids.wikidata': `!${items(50, (id) => id)}` }),
        ).rejects.toMatchObject({
          data: {
            recovery: {
              hint: expect.stringMatching(/The two keys hold 36 of these 50: .* under `openalex`/),
            },
          },
        });
      });

      /** OpenAlex refuses a request line over 8,190 bytes, whichever keys carry the list. */
      it('names a count for a negated list that fits with both keys full (gh #182)', async () => {
        const list = (count: number, from: number) =>
          `!${Array.from({ length: count }, (_, i) => `Q${100_000_000 + from + i}`).join('|')}`;
        const failure = await searchWith('funders', { wikidata: list(26, 0) }).catch(
          (error: unknown) => error,
        );
        const hint = JSON.stringify((failure as McpError).data?.recovery);
        const count = Number(/Put at most (\d+) of the IDs under each/.exec(hint)?.[1]);
        expect(count).toBe(18);

        const filters = { wikidata: list(count, 0), 'ids.wikidata': list(count, 500) };
        expect(await searchWith('funders', filters)).toContain(',ids.wikidata:!');
        const url = String(vi.mocked(globalThis.fetch).mock.calls.at(-1)?.[0]);
        // The rest of the call gets the 900 bytes left: a key, a cursor, a sort, more fields.
        expect(url.length).toBeLessThan(8_190 - 900);
      });

      it('counts an empty alternative for nothing in the number it names (gh #182)', async () => {
        await expect(
          searchWith('funders', { 'ids.wikidata': `${items(26, (id) => id)}|` }),
        ).rejects.toMatchObject({ message: expect.stringMatching(/takes at most 25 IDs/) });
      });

      describe('storedWikidataListNotice (gh #182)', () => {
        it.each([
          ['25 page URLs', { 'ids.wikidata': items(25, page) }],
          ['an unrelated key', { display_name: items(26, page) }],
          ['the one-spelling works key', { 'concepts.wikidata': items(26, page) }],
          ['no filters', undefined],
        ])('says nothing of %s', (_label, filters) => {
          expect(storedWikidataListNotice(filters)).toBeUndefined();
        });

        it('says what a longer list matches, and how to match every spelling', () => {
          expect(storedWikidataListNotice({ 'ids.wikidata': wikidataPages(26) })).toBe(
            STORED_WIKIDATA_LIST_NOTICE,
          );
        });

        it('says what a longer negated list excludes, which separate calls cannot', () => {
          expect(storedWikidataListNotice({ wikidata: `!${wikidataPages(26)}` })).toBe(
            '`wikidata` lists too many Wikidata URLs to send each in every spelling OpenAlex stores, so it excludes only records stored in the spelling given. A URL read off an OpenAlex record excludes that record, but not another that stores the same ID in another spelling. To exclude every spelling, put at most 18 of the IDs under each of `wikidata` and `ids.wikidata`, which exclude together in one call; separate calls each exclude only their own.',
          );
        });

        it('names a way to exclude more than both keys hold', () => {
          expect(storedWikidataListNotice({ wikidata: `!${wikidataPages(36)}` })).not.toContain(
            '`openalex`',
          );
          expect(storedWikidataListNotice({ wikidata: `!${wikidataPages(37)}` })).toMatch(
            /The two keys hold 36 of these 37: .* under `openalex` \("!F1\|F2"\), up to 100\.$/,
          );
        });
      });
    });

    it('still refuses a comma-joined list, whose fix is "|"', async () => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          { entityType: 'institutions', filters: { ror: `http://ror.org/021nxhr62,${ROR}` } },
          createMockContext(),
        ),
      ).rejects.toMatchObject({ data: { reason: 'comma_in_filter_value', filterKey: 'ror' } });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('still refuses a "|" beside an AND', async () => {
      routeFetch({});
      const service = await getService();
      await expect(
        service.search(
          {
            entityType: 'institutions',
            filters: { ror: 'http://ror.org/a http://ror.org/b|http://ror.org/c' },
          },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        data: { reason: 'mixed_and_or_in_filter_value', filterKey: 'ror' },
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  // --- Abstract reconstruction ---

  describe('reconstructAbstract', () => {
    it('reconstructs abstract from inverted index and drops the raw index', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [
              {
                id: 'W1',
                display_name: 'Test',
                abstract_inverted_index: {
                  Machine: [0],
                  learning: [1],
                  is: [2],
                  great: [3],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());

      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toHaveProperty('abstract', 'Machine learning is great');
      expect(result.results[0]).not.toHaveProperty('abstract_inverted_index');
    });

    it('handles words appearing at multiple positions', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [
              {
                id: 'W1',
                display_name: 'Test',
                abstract_inverted_index: {
                  the: [0, 4],
                  cat: [1],
                  sat: [2],
                  on: [3],
                  mat: [5],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());

      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toHaveProperty('abstract', 'the cat sat on the mat');
    });

    /**
     * OpenAlex sends `abstract_inverted_index: null` for a selected abstract it does not hold, so a
     * page carries `abstract` on every record: text where there is an index, null where there is
     * not. (gh #171)
     */
    it.each([
      ['null', null],
      ['a string', 'Hello world'],
      ['an array', [0, 1]],
      ['a number', 0],
      ['false', false],
    ])(
      'returns abstract: null for an index that is %s, beside a reconstructed one',
      async (_label, index) => {
        routeFetch({
          '/works': () =>
            jsonResponse({
              meta: { count: 2, per_page: 25, next_cursor: null },
              results: [
                {
                  id: 'W1',
                  display_name: 'With',
                  abstract_inverted_index: { Proteins: [0], matter: [1] },
                },
                { id: 'W2', display_name: 'Without', abstract_inverted_index: index },
              ],
            }),
        });

        const service = await getService();
        const result = await service.search(
          { entityType: 'works', select: ['abstract'] },
          createMockContext(),
        );

        expect(result.results).toEqual([
          { id: 'W1', display_name: 'With', abstract: 'Proteins matter' },
          { id: 'W2', display_name: 'Without', abstract: null },
        ]);
      },
    );

    it.each([
      [['abstract']],
      [['abstract_inverted_index']],
      [['*']],
      [['abstract', 'author_list']],
    ])('returns abstract: null on an id lookup selecting %j', async (select) => {
      routeFetch({
        '/works/W4323655724': () =>
          jsonResponse({
            id: 'https://openalex.org/W4323655724',
            display_name: 'No abstract',
            abstract_inverted_index: null,
          }),
      });

      const service = await getService();
      const result = await service.search(
        { entityType: 'works', id: 'W4323655724', select },
        createMockContext(),
      );

      expect(result.results).toEqual([
        {
          id: 'https://openalex.org/W4323655724',
          display_name: 'No abstract',
          abstract: null,
        },
      ]);
    });

    it('adds no abstract to a record OpenAlex sent without the index', async () => {
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta: { count: 1, per_page: 25, next_cursor: null },
            results: [{ id: 'W1', display_name: 'Unselected', doi: null }],
          }),
      });

      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['doi'] },
        createMockContext(),
      );

      expect(result.results).toEqual([{ id: 'W1', display_name: 'Unselected', doi: null }]);
    });
  });

  // --- HTML entity decoding ---

  describe('decodeHtmlEntities', () => {
    it('decodes numeric entities in display_name', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [
              {
                id: 'S1',
                display_name: 'Nature Clinical Practice Gastroenterology &#38; Hepatology',
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'sources' }, createMockContext());

      expect(result.results[0]).toHaveProperty(
        'display_name',
        'Nature Clinical Practice Gastroenterology & Hepatology',
      );
    });

    it('decodes malformed entities missing the trailing semicolon (real OpenAlex data)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            results: [
              {
                id: 'S1',
                display_name: 'Nature Clinical Practice Gastroenterology &#38 Hepatology',
                entity_type: 'source',
                cited_by_count: 0,
                works_count: 0,
                external_id: null,
                hint: null,
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.autocomplete(
        { entityType: 'sources', query: 'nature' },
        createMockContext(),
      );

      expect(result.results[0]?.display_name).toBe(
        'Nature Clinical Practice Gastroenterology & Hepatology',
      );
    });

    it('decodes hex entities in nested string fields', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [
              {
                id: 'W1',
                display_name: 'Test',
                primary_location: { source: { raw_source_name: 'Foo &#x27E9; Bar' } },
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());

      const location = result.results[0]?.primary_location as {
        source: { raw_source_name: string };
      };
      expect(location.source.raw_source_name).toBe('Foo ⟩ Bar');
    });

    it('decodes named entities (&amp; &lt; &gt;) in autocomplete results', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            results: [
              {
                id: 'A1',
                display_name: 'Smith &amp; Jones',
                entity_type: 'author',
                cited_by_count: 0,
                works_count: 0,
                external_id: null,
                hint: '&lt;hint&gt;',
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.autocomplete(
        { entityType: 'authors', query: 'smith' },
        createMockContext(),
      );

      expect(result.results[0]).toMatchObject({
        display_name: 'Smith & Jones',
        hint: '<hint>',
      });
    });

    it('passes through strings with no entities unchanged', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [{ id: 'W1', display_name: 'Plain Title' }],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());
      expect(result.results[0]?.display_name).toBe('Plain Title');
    });

    it('leaves unknown named entities intact', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [{ id: 'W1', display_name: 'Foo &madeupentity; Bar' }],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());
      expect(result.results[0]?.display_name).toBe('Foo &madeupentity; Bar');
    });

    it('leaves out-of-range numeric code points intact instead of throwing', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [{ id: 'W1', display_name: 'Decimal &#9999999999; Hex &#xFFFFFF; Done' }],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());
      expect(result.results[0]?.display_name).toBe('Decimal &#9999999999; Hex &#xFFFFFF; Done');
    });

    it('decodes entities that live in abstract_inverted_index word keys', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [
              {
                id: 'W1',
                display_name: 'Test',
                abstract_inverted_index: {
                  Apple: [0],
                  '&amp;': [1],
                  Friends: [2],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );

      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());
      expect(result.results[0]).toHaveProperty('abstract', 'Apple & Friends');
    });

    it('decodes entities in analyze group_by labels', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 100 },
            group_by: [
              {
                key: 'https://openalex.org/I1',
                key_display_name: 'University &#38; Research Inst',
                count: 50,
              },
            ],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'authorships.institutions.id' },
        createMockContext(),
      );
      expect(result.groups[0]?.key_display_name).toBe('University & Research Inst');
    });

    // Characterization — behavior #2 established that the fuller decoder must keep.

    it('decodes a legacy named entity missing its semicolon (live sources S2765019955)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [{ id: 'S2765019955', display_name: 'Head &amp Neck' }],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.search({ entityType: 'sources' }, createMockContext());
      expect(result.results[0]?.display_name).toBe('Head & Neck');
    });

    it('decodes in a single pass — a double-encoded entity keeps one level', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [{ id: 'W1', display_name: 'double &amp;lt; stays &amp;#38;' }],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());
      expect(result.results[0]?.display_name).toBe('double &lt; stays &#38;');
    });

    it('decodes an encoded comparison and leaves a literal one alone', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [{ id: 'W1', display_name: 'A &lt; B and A < B' }],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());
      expect(result.results[0]?.display_name).toBe('A < B and A < B');
    });
  });

  // --- Provider text normalization: full entity table, markup (gh #76) ---

  describe('provider text normalization (gh #76)', () => {
    function respondWith(body: unknown) {
      vi.mocked(globalThis.fetch).mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify(body), { status: 200 })),
      );
    }

    async function searchOne(record: Record<string, unknown>) {
      respondWith({ meta: { count: 1, per_page: 1 }, results: [{ id: 'W1', ...record }] });
      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());
      return result.results[0] as Record<string, unknown>;
    }

    it.each([
      ['&cacute;', 'ć'],
      ['&lstrok;', 'ł'],
      ['&alpha;', 'α'],
      ['&Alpha;', 'Α'],
      ['&le;', '≤'],
      ['&times;', '×'],
      ['&frac12;', '½'],
      ['&sup2;', '²'],
      ['&NotNestedGreaterGreater;', '⪢̸'],
    ])('decodes the WHATWG named reference %s', async (entity, decoded) => {
      const record = await searchOne({ display_name: `x ${entity} y` });
      expect(record.display_name).toBe(`x ${decoded} y`);
    });

    // Live titles carry these recased by an upper- or title-cased source (W4313549949, W4210800286).
    it.each([
      ['&NBSP;', ' '],
      ['&Nbsp;', ' '],
      ['&Quot;', '"'],
      ['&Amp;', '&'],
      ['&APOS;', "'"],
      ['&Lt;', '≪'],
    ])(
      'decodes the recased reference %s by its own table entry, else its lowercase name',
      async (entity, decoded) => {
        const record = await searchOne({ display_name: `x ${entity} y` });
        expect(record.display_name).toBe(`x ${decoded} y`);
      },
    );

    it('decodes the live author name W4407736232 carries', async () => {
      const record = await searchOne({
        display_name: 'Test',
        authorships: [{ raw_author_name: 'Radovi&cacute; Vesela' }],
      });
      expect((record.authorships as { raw_author_name: string }[])[0]?.raw_author_name).toBe(
        'Radović Vesela',
      );
    });

    it.each([
      '&constructor;',
      '&toString;',
      '&__proto__;',
      '&hasOwnProperty;',
      '&valueOf;',
      '&madeupentity;',
      '&constructor',
    ])('leaves the non-entity %s literal instead of reading Object.prototype', async (text) => {
      const record = await searchOne({ display_name: `Proto ${text} end` });
      expect(record.display_name).toBe(`Proto ${text} end`);
    });

    it('leaves a legacy name followed by = or an alphanumeric literal (URL query strings)', async () => {
      // A source name is provider text, and repositories often give their URL as one.
      const url = 'http://e.x/F?func=service&copy=1&lang=de&not=2&notit;&ampx&sup23';
      const record = await searchOne({
        display_name: 'Test',
        primary_location: { raw_source_name: url },
      });
      expect((record.primary_location as { raw_source_name: string }).raw_source_name).toBe(url);
    });

    it('decodes entities before handling tags, so an encoded tag unwraps (W4382882763)', async () => {
      const record = await searchOne({
        display_name: 'Test',
        primary_location: {
          raw_source_name: 'Revision of the Genus &lt;i&gt;Urosigalphus&lt;/i&gt; Ashmead',
        },
      });
      expect((record.primary_location as { raw_source_name: string }).raw_source_name).toBe(
        'Revision of the Genus Urosigalphus Ashmead',
      );
    });

    it('removes HTML comments from a title and a reconstructed abstract (W2607219574)', async () => {
      const comment = '<!-- No EquationSource Format="TEX", only image -->';
      const record = await searchOne({
        display_name: `Invariant approximations, generalized "Equation missing" ${comment}-contractions`,
        abstract_inverted_index: {
          We: [0],
          prove: [1],
          '<!--': [2],
          No: [3],
          EquationSource: [4],
          'Format="TEX",': [5],
          only: [6],
          image: [7],
          '-->': [8],
          'results.': [9],
        },
      });
      expect(record.display_name).toBe(
        'Invariant approximations, generalized "Equation missing" -contractions',
      );
      expect(record.abstract).toBe('We prove  results.');
    });

    it('unwraps inline-formula/tex-math markup in an abstract (W7114890785)', async () => {
      const record = await searchOne({
        display_name: 'Test',
        abstract_inverted_index: {
          the: [0],
          '<inline-formula': [1],
          'xmlns:mml="http://www.w3.org/1998/Math/MathML"': [2],
          'xmlns:xlink="http://www.w3.org/1999/xlink"><tex-math': [3],
          'notation="LaTeX">$\\bf': [4],
          '{B\\times': [5],
          '\\tau': [6],
          '_{c}}$</tex-math></inline-formula>': [7],
          product: [8],
        },
      });
      expect(record.abstract).toBe('the $\\bf {B\\times \\tau _{c}}$ product');
    });

    it.each([
      ['Fish <Actinopterygii>'],
      ['Pinus <genus>'],
      ['redshift 1.7<z<3'],
      ['indices i1<i2<i3'],
      ['A < B'],
      ['https://doi.org/10.1002/(sici)1097-4636(199604)30:4<521::aid-jbm11>3.0.co;2-u'],
      ['<notatag> <i2> <em'],
    ])('keeps non-allowlisted angle-bracket text literal: %s', async (text) => {
      const record = await searchOne({ display_name: text });
      expect(record.display_name).toBe(text);
    });

    it('unwraps allowlisted inline markup, JATS, and MathML', async () => {
      const record = await searchOne({
        display_name:
          '<i>E. coli</i> <B>bold</B> <jats:italic>x</jats:italic> <span class="a">s</span> <mml:math><mml:mi>y</mml:mi></mml:math> <sc>Sc</sc>',
      });
      expect(record.display_name).toBe('E. coli bold x s y Sc');
    });

    it('turns block elements into paragraph breaks and sub/sup into TeX-style marks', async () => {
      const record = await searchOne({
        display_name: 'Test',
        abstract_inverted_index: {
          '<jats:p>First': [0],
          'H<sub>2</sub>O': [1],
          '10<sup>-3</sup>.</jats:p><jats:p>Second.<br/>Third.</jats:p>': [2],
        },
      });
      expect(record.abstract).toBe('First H_{2}O 10^{-3}.\n\nSecond.\n\nThird.');
    });

    it('strips tags to a fixed point, so no allowlisted tag re-forms', async () => {
      const record = await searchOne({ display_name: 'a <<i>i>b<<<b>b>b> c <!<!---->-- x --> d' });
      expect(record.display_name).toBe('a b c  d');
      expect(String(record.display_name)).not.toMatch(/<(?:i|b)>/);
    });

    it('normalizes a value several levels down inside arrays of objects', async () => {
      const record = await searchOne({
        display_name: 'Test',
        authorships: [
          { author: { display_name: 'First' } },
          {
            institutions: [
              { display_name: 'Inst' },
              {
                lineage: [
                  { display_name: '&lt;b&gt;Deep&lt;/b&gt; &amp; &alpha;-Lab &constructor;' },
                ],
              },
            ],
          },
        ],
      });
      const authorships = record.authorships as {
        institutions?: { lineage?: { display_name: string }[] }[];
      }[];
      expect(authorships[1]?.institutions?.[1]?.lineage?.[0]?.display_name).toBe(
        'Deep & α-Lab &constructor;',
      );
    });

    it('keeps empty strings, numbers, and booleans as they are', async () => {
      const record = await searchOne({
        display_name: '',
        cited_by_count: 0,
        is_oa: false,
        abstract_inverted_index: {},
      });
      expect(record).toMatchObject({
        display_name: '',
        cited_by_count: 0,
        is_oa: false,
        abstract: '',
      });
    });

    it('keeps a null display_name null on a sparse record (gh #51)', async () => {
      const record = await searchOne({ display_name: null, type: 'paratext' });
      expect(record.display_name).toBeNull();
      expect(record.type).toBe('paratext');
    });

    it('normalizes an autocomplete match in one pass', async () => {
      respondWith({
        results: [
          {
            id: 'https://openalex.org/S1',
            display_name: '**Bold** &constructor; &frac12;',
            entity_type: 'source',
            cited_by_count: 1,
            works_count: 1,
            external_id: null,
            hint: 'Pub &lt;i&gt;x&lt;/i&gt; &amp;lt;',
          },
        ],
      });
      const service = await getService();
      const result = await service.autocomplete(
        { entityType: 'sources', query: 'bold' },
        createMockContext(),
      );
      expect(result.results[0]).toMatchObject({
        display_name: '**Bold** &constructor; ½',
        hint: 'Pub x &lt;',
      });
    });

    it('normalizes the identifier path exactly once (resolveIdentifier reuses search)', async () => {
      respondWith({
        id: 'https://openalex.org/A1',
        display_name: 'Radovi&cacute; &amp;lt;V&amp;gt;',
        last_known_institutions: [{ display_name: '&lt;i&gt;Inst&lt;/i&gt; &amp;amp; Co' }],
      });
      const service = await getService();
      const result = await service.resolveIdentifier(
        { entityTypes: ['authors'], id: 'A1', scheme: 'openalex' },
        createMockContext(),
      );
      expect(result.results[0]).toMatchObject({
        display_name: 'Radović &lt;V&gt;',
        hint: 'Inst &amp; Co',
      });
    });

    it('normalizes analyze labels but keeps the group key byte-identical to upstream', async () => {
      respondWith({
        meta: { count: 3 },
        group_by: [
          {
            key: 'Law &amp; Society',
            key_display_name: '# Journal &constructor; <i>Ann</i> &frac12;',
            count: 2,
          },
          { key: 'https://openalex.org/S2', key_display_name: '&lt;genus&gt; source', count: 1 },
        ],
      });
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'primary_location.source.id' },
        createMockContext(),
      );
      expect(result.groups).toEqual([
        {
          key: 'Law &amp; Society',
          key_display_name: '# Journal &constructor; Ann ½',
          count: 2,
        },
        { key: 'https://openalex.org/S2', key_display_name: '<genus> source', count: 1 },
      ]);
    });

    /**
     * XML/JATS delimiters and double-escaped line breaks (gh #89). Strings are copied from each
     * named record's upstream text as of 2026-09-30.
     */
    describe('delimiters and literal \\n (gh #89)', () => {
      const CDATA_TITLE = '<![CDATA[Immune cellular response to HPV: current concepts]]>';
      const TITLE = 'Immune cellular response to HPV: current concepts';
      const IOP_ABSTRACT = String.raw`sodium blueshifted by <?CDATA $(8\pm 2)$?> <?MML ( 8 ± 2 ) ?> km s −1 , this likely implies`;
      const IOP_NORMALIZED = String.raw`sodium blueshifted by $(8\pm 2)$ km s −1 , this likely implies`;
      const LOST_CLOSER = String.raw`it satisfies AX=bX≥O ]] <![CDATA[$$AX = bX \geqslant O$$ where A is`;
      const LOST_CLOSER_NORMALIZED = String.raw`it satisfies AX=bX≥O $$AX = bX \geqslant O$$ where A is`;

      /** The inverted index OpenAlex serves in place of an abstract: word → positions. */
      function invertedIndex(text: string): Record<string, number[]> {
        const index: Record<string, number[]> = {};
        text.split(' ').forEach((word, position) => {
          index[word] = [...(index[word] ?? []), position];
        });
        return index;
      }

      it('unwraps a CDATA-wrapped title and display_name (W2143241432)', async () => {
        const record = await searchOne({ display_name: CDATA_TITLE, title: CDATA_TITLE });
        expect(record.display_name).toBe(TITLE);
        expect(record.title).toBe(TITLE);
      });

      it('turns the literal \\n in a title into spaces (W3100494400)', async () => {
        const record = await searchOne({
          title: String.raw`VISIR / VLT mid-infrared imaging of Seyfert\n nuclei: \n nuclear dust emission and the Seyfert-2 dichotomy`,
        });
        expect(record.title).toBe(
          'VISIR / VLT mid-infrared imaging of Seyfert nuclei: nuclear dust emission and the Seyfert-2 dichotomy',
        );
      });

      it.each([
        ['an IOP instruction pair (W3105622196)', IOP_ABSTRACT, IOP_NORMALIZED],
        ['a lost ]] before a CDATA opener (W2337004314)', LOST_CLOSER, LOST_CLOSER_NORMALIZED],
      ])(
        'normalizes %s in an abstract rebuilt from its inverted index',
        async (_l, raw, expected) => {
          const record = await searchOne({
            display_name: 'Test',
            abstract_inverted_index: invertedIndex(raw),
          });
          expect(record.abstract).toBe(expected);
        },
      );

      it('normalizes a raw_author_name nested two levels down', async () => {
        const record = await searchOne({
          display_name: 'Test',
          authorships: [
            { author: { display_name: 'First' } },
            { raw_author_name: String.raw`A.\n <?CDATA Smith?>` },
          ],
        });
        expect((record.authorships as { raw_author_name?: string }[])[1]?.raw_author_name).toBe(
          'A. Smith',
        );
      });

      it('carries the normalized text on both tool surfaces', async () => {
        respondWith({
          id: 'https://openalex.org/W2143241432',
          display_name: CDATA_TITLE,
          title: CDATA_TITLE,
          abstract_inverted_index: invertedIndex(`${IOP_ABSTRACT} ${LOST_CLOSER}`),
        });
        await getService();
        const { searchEntitiesTool } = await import(
          '@/mcp-server/tools/definitions/search-entities.tool.js'
        );

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W2143241432',
          select: ['title', 'abstract'],
        });

        expect(result.isError).toBeFalsy();
        const work = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0];
        expect(work?.title).toBe(TITLE);
        expect(work?.abstract).toBe(`${IOP_NORMALIZED} ${LOST_CLOSER_NORMALIZED}`);
        const text = (result.content ?? [])
          .map((block) => ('text' in block ? block.text : ''))
          .join('\n');
        expect(text).toContain(`### ${TITLE}`);
        expect(text).toContain(`**Abstract:** ${IOP_NORMALIZED} ${LOST_CLOSER_NORMALIZED}`);
        expect(text).not.toMatch(/CDATA|<\?MML|\]\]/);
      });
    });

    /**
     * Identifiers leave byte-identical to upstream, so each one resolves when passed back. W7134264040's
     * DOI is stored with a literal `&amp;`; the decoded `&itemid=129` form is not found.
     */
    describe('identifiers pass through (gh #94)', () => {
      const DOI = 'https://doi.org/10.1051/0004-6361/200912724&amp;itemid=129';
      const WORK = {
        id: 'https://openalex.org/W7134264040',
        display_name: 'Seyfert &amp; <i>nuclei</i>',
        doi: DOI,
        ids: { openalex: 'https://openalex.org/W7134264040', doi: DOI },
        primary_location: {
          landing_page_url: DOI,
          pdf_url: 'https://e.x/get.pdf?a=1&amp;b=2',
          source: {
            id: 'https://openalex.org/S1',
            display_name: 'Astron. &amp; Astrophys.',
            host_organization_lineage: ['https://openalex.org/P1&amp;x'],
          },
        },
        authorships: [
          {
            author: { display_name: 'A. &amp; B.', orcid: 'https://orcid.org/0000-0001&lt;2' },
            raw_author_name: 'A. &amp; B.',
          },
        ],
      };

      it('returns identifiers byte-identical and display text normalized, nested levels included', async () => {
        const record = await searchOne(WORK);
        expect(record).toEqual({
          ...WORK,
          display_name: 'Seyfert & nuclei',
          primary_location: {
            ...WORK.primary_location,
            source: { ...WORK.primary_location.source, display_name: 'Astron. & Astrophys.' },
          },
          authorships: [
            {
              author: { display_name: 'A. & B.', orcid: 'https://orcid.org/0000-0001&lt;2' },
              raw_author_name: 'A. & B.',
            },
          ],
        });
      });

      it('returns autocomplete identifiers byte-identical and names normalized', async () => {
        respondWith({
          results: [
            {
              id: 'https://openalex.org/A1&amp;',
              display_name: 'A. &amp; B.',
              entity_type: 'author',
              cited_by_count: 1,
              works_count: 1,
              external_id: 'https://orcid.org/0000-0001&amp;2',
              hint: 'Inst &amp; Co',
            },
          ],
        });
        const service = await getService();
        const result = await service.autocomplete(
          { entityType: 'authors', query: 'a' },
          createMockContext(),
        );
        expect(result.results[0]).toMatchObject({
          id: 'https://openalex.org/A1&amp;',
          display_name: 'A. & B.',
          external_id: 'https://orcid.org/0000-0001&amp;2',
          hint: 'Inst & Co',
        });
      });

      it('carries the upstream DOI on both surfaces of openalex_search_entities', async () => {
        respondWith(WORK);
        await getService();
        const { searchEntitiesTool } = await import(
          '@/mcp-server/tools/definitions/search-entities.tool.js'
        );

        const result = await runToolContract(searchEntitiesTool, {
          entity_type: 'works',
          id: 'W7134264040',
          select: ['doi', 'ids', 'primary_location'],
        });

        expect(result.isError).toBeFalsy();
        const work = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0];
        expect(work?.doi).toBe(DOI);
        expect(work?.ids).toEqual(WORK.ids);
        const text = (result.content ?? [])
          .map((block) => ('text' in block ? block.text : ''))
          .join('\n');
        expect(text).toContain(`**DOI:** ${DOI}`);
        expect(text).toContain(`landing_page_url: ${DOI}`);
      });

      it('carries the upstream DOI on both surfaces of openalex_resolve_name', async () => {
        respondWith({
          results: [
            {
              id: WORK.id,
              display_name: 'Seyfert &amp; nuclei',
              entity_type: 'work',
              cited_by_count: 1,
              works_count: null,
              external_id: DOI,
              hint: 'A. &amp; B.',
            },
          ],
        });
        await getService();
        const { resolveNameTool } = await import(
          '@/mcp-server/tools/definitions/resolve-name.tool.js'
        );

        const result = await runToolContract(resolveNameTool, {
          entity_type: 'works',
          query: 'seyfert nuclei',
        });

        expect(result.isError).toBeFalsy();
        const match = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0];
        expect(match).toMatchObject({
          id: WORK.id,
          display_name: 'Seyfert & nuclei',
          external_id: DOI,
          hint: 'A. & B.',
        });
        const text = (result.content ?? [])
          .map((block) => ('text' in block ? block.text : ''))
          .join('\n');
        expect(text).toContain(DOI);
      });
    });
  });

  // --- Unknown group_by bucket (gh #75) ---

  describe('unknown group_by bucket (gh #75)', () => {
    function respondWithGroups(
      groups: { key: string; key_display_name: string | null; count: number }[],
    ) {
      vi.mocked(globalThis.fetch).mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ meta: { count: 100 }, group_by: groups }), {
            status: 200,
          }),
        ),
      );
    }

    it.each([
      ['apc_paid.value_usd', '-111.0', '-111.0'],
      ['apc_list.value_usd', '-111', '-111'],
      ['apc_paid.value_usd (order: key)', 'unknown', 'unknown'],
      ['primary_topic.subfield.id', 'https://openalex.org/subfields/unknown', 'unknown'],
      ['language', 'https://openalex.org/languages/unknown', 'unknown'],
      // Country-code fields key it in upper case (gh #157).
      [
        'authorships.institutions.country_code',
        'https://openalex.org/countries/UNKNOWN',
        'unknown',
      ],
    ])('flags the %s bucket keyed %s with is_unknown', async (_field, key, display) => {
      respondWithGroups([
        { key, key_display_name: display, count: 48777 },
        { key: '0.0', key_display_name: '0.0', count: 12 },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'apc_paid.value_usd', includeUnknown: true },
        createMockContext(),
      );
      expect(result.groups).toEqual([
        { key, key_display_name: display, count: 48777, is_unknown: true },
        { key: '0.0', key_display_name: '0.0', count: 12 },
      ]);
    });

    /**
     * Every country-code group_by field the tool lists keys its missing-value bucket
     * `https://openalex.org/countries/UNKNOWN`, upper case, unlike the lower-case `/unknown` of
     * other ID fields (live sweep of every groupable field on all nine entity types, 2026-12-05).
     * (gh #157)
     */
    it.each([
      ['works', 'authorships.countries'],
      ['works', 'authorships.institutions.country_code'],
      ['works', 'institutions.country_code'],
      ['authors', 'affiliations.institution.country_code'],
      ['authors', 'last_known_institutions.country_code'],
      ['sources', 'country_code'],
      ['funders', 'country_code'],
      ['awards', 'institution_awarded.country_code'],
      ['awards', 'recipient_countries.country_code'],
    ] as const)(
      'flags the upper-case country bucket on %s %s (gh #157)',
      async (entityType, field) => {
        respondWithGroups([
          {
            key: 'https://openalex.org/countries/UNKNOWN',
            key_display_name: 'unknown',
            count: 3524,
          },
          { key: 'https://openalex.org/countries/US', key_display_name: 'United States', count: 9 },
        ]);
        const service = await getService();
        const result = await service.analyze(
          { entityType, groupBy: field, includeUnknown: true },
          createMockContext(),
        );
        expect(lastFetchUrl().pathname).toBe(`/${entityType}`);
        expect(lastFetchUrl().searchParams.get('group_by')).toBe(`${field}:include_unknown`);
        expect(result.groups).toEqual([
          {
            key: 'https://openalex.org/countries/UNKNOWN',
            key_display_name: 'unknown',
            count: 3524,
            is_unknown: true,
          },
          { key: 'https://openalex.org/countries/US', key_display_name: 'United States', count: 9 },
        ]);
      },
    );

    it('never flags a group when include_unknown is off', async () => {
      respondWithGroups([
        { key: '-111', key_display_name: '-111', count: 5 },
        { key: 'unknown', key_display_name: 'unknown', count: 3 },
        { key: 'https://openalex.org/countries/UNKNOWN', key_display_name: 'unknown', count: 2 },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year', includeUnknown: false },
        createMockContext(),
      );
      expect(result.groups.every((g) => !('is_unknown' in g))).toBe(true);
    });

    it.each([undefined, false, true])(
      'combines the native suffix with includeUnknown=%s (gh #75)',
      async (includeUnknown) => {
        respondWithGroups([
          { key: '-111', key_display_name: '-111', count: 230 },
          { key: '2026', key_display_name: '2026', count: 8898 },
        ]);
        const service = await getService();
        const result = await service.analyze(
          { entityType: 'works', groupBy: 'publication_year:include_unknown', includeUnknown },
          createMockContext(),
        );
        expect(lastFetchUrl().searchParams.get('group_by')).toBe(
          'publication_year:include_unknown',
        );
        expect(result.groups).toEqual([
          { key: '-111', key_display_name: '-111', count: 230, is_unknown: true },
          { key: '2026', key_display_name: '2026', count: 8898 },
        ]);
      },
    );

    it('preserves null labels on an unknown bucket and a known group (gh #119)', async () => {
      respondWithGroups([
        { key: 'unknown', key_display_name: null, count: 230 },
        { key: 'https://openalex.org/languages/ceb', key_display_name: null, count: 58044 },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'language:include_unknown' },
        createMockContext(),
      );
      expect(result.groups).toEqual([
        { key: 'unknown', key_display_name: null, count: 230, is_unknown: true },
        { key: 'https://openalex.org/languages/ceb', key_display_name: null, count: 58044 },
      ]);
    });

    it('flags nothing on a page with no unknown bucket', async () => {
      respondWithGroups([
        { key: '2024', key_display_name: '2024', count: 5 },
        { key: '2023', key_display_name: '2023', count: 3 },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year', includeUnknown: true },
        createMockContext(),
      );
      expect(result.groups.every((g) => !('is_unknown' in g))).toBe(true);
    });

    it('matches only the /unknown path segment case-insensitively, never a bare value in another case', async () => {
      respondWithGroups([
        { key: 'Unknown', key_display_name: 'Unknown', count: 5 },
        { key: 'https://openalex.org/I1unknown', key_display_name: 'Inst', count: 4 },
        { key: 'https://openalex.org/countries/Unknown', key_display_name: 'unknown', count: 3 },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'authorships.institutions.id', includeUnknown: true },
        createMockContext(),
      );
      expect(result.groups.map((g) => g.is_unknown === true)).toEqual([false, false, true]);
    });
  });

  // --- Select translation (abstract → abstract_inverted_index, year → publication_year, …) ---

  describe('translateSelect', () => {
    it('rewrites select: ["abstract"] to abstract_inverted_index for works', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', select: ['id', 'display_name', 'abstract'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,abstract_inverted_index',
      );
    });

    it('rewrites year → publication_year and authors → authorships for works', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', select: ['id', 'display_name', 'year', 'authors'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,publication_year,authorships',
      );
    });

    it('translates abstract on singleton id lookup', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search(
        { entityType: 'works', id: 'W1', select: ['id', 'display_name', 'abstract'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,abstract_inverted_index',
      );
    });

    it('does not translate abstract for non-works entities', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'authors', select: ['id', 'display_name', 'abstract'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,abstract');
    });

    it('does not translate year on non-works entities', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'authors', select: ['id', 'display_name', 'year'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,year');
    });

    /**
     * Bibliometrics live under `summary_stats` upstream, and `select` projects top-level
     * fields only — so `select: ["h_index"]` was a 400 that named 21 valid fields, none of
     * them resembling what the caller asked for. Aliasing the leaf to its parent makes the
     * first call succeed. (gh #64)
     */
    it.each([
      ['authors', 'h_index'],
      ['sources', 'i10_index'],
      ['institutions', '2yr_mean_citedness'],
      ['publishers', 'h_index'],
      ['funders', 'h_index'],
    ])('aliases a summary_stats leaf to its parent on %s', async (entityType, leaf) => {
      const service = await getService();
      await service.search(
        {
          entityType: entityType as Parameters<typeof service.search>[0]['entityType'],
          select: ['id', 'display_name', leaf],
        },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,summary_stats');
    });

    it('projects summary_stats once when several of its leaves are requested (gh #64)', async () => {
      const service = await getService();
      await service.search(
        {
          entityType: 'authors',
          select: ['h_index', 'i10_index', '2yr_mean_citedness'],
        },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,summary_stats');
    });

    it('leaves the canonical summary_stats name untouched (gh #64)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'authors', select: ['id', 'display_name', 'summary_stats'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,summary_stats');
    });

    it('collapses a leaf requested alongside its canonical parent (gh #64)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'authors', select: ['summary_stats', 'h_index'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,summary_stats');
    });

    it.each([
      ['works', 'works keeps only its own alias map'],
      ['topics', 'topics expose no summary_stats upstream'],
      ['keywords', 'keywords expose no summary_stats upstream'],
    ])('does not alias h_index on %s — %s (gh #64)', async (entityType) => {
      const service = await getService();
      await service.search(
        {
          entityType: entityType as Parameters<typeof service.search>[0]['entityType'],
          select: ['id', 'display_name', 'h_index'],
        },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,h_index');
    });

    /**
     * The alias maps are plain object literals, so reading a name an `Object.prototype` member
     * carries returned the inherited member — a function, or the prototype object itself for
     * `__proto__` — and its string form went upstream as the field name. (gh #93)
     */
    it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
      'passes a %s select field through unchanged on both alias maps (gh #93)',
      async (field) => {
        const service = await getService();
        for (const entityType of ['works', 'authors'] as const) {
          await service.search({ entityType, select: [field] }, createMockContext());
          expect(lastFetchUrl().searchParams.get('select')).toBe(`id,display_name,${field}`);
        }
      },
    );

    it('translates real aliases beside a prototype-member name in one request (gh #93)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', select: ['authors', 'constructor', 'year'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,authorships,constructor,publication_year',
      );
      await service.search(
        { entityType: 'authors', select: ['toString', 'h_index'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,toString,summary_stats',
      );
    });

    /**
     * On sources OpenAlex names a journal's publisher `host_organization_name`; `publisher` is
     * a 400 whose ranked suggestions cannot reach it. The alias shares the sources map with the
     * summary_stats leaves, so both kinds translate in one request. (gh #97)
     */
    it.each([
      [['publisher'], 'id,display_name,host_organization_name'],
      [['publisher', 'host_organization_name'], 'id,display_name,host_organization_name'],
      [['publisher', 'h_index'], 'id,display_name,host_organization_name,summary_stats'],
    ])('aliases sources select %j to host_organization_name (gh #97)', async (select, sent) => {
      const service = await getService();
      await service.search({ entityType: 'sources', select }, createMockContext());
      expect(lastFetchUrl().searchParams.get('select')).toBe(sent);
    });

    it('aliases publisher on a sources id lookup too (gh #97)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'S1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search(
        { entityType: 'sources', id: 'S137773608', select: ['publisher'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,host_organization_name',
      );
    });

    it.each(['works', 'publishers', 'authors', 'topics'] as const)(
      'forwards publisher untranslated in %s select, where no field carries it (gh #97)',
      async (entityType) => {
        const service = await getService();
        await service.search({ entityType, select: ['publisher'] }, createMockContext());
        expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,publisher');
      },
    );

    it('leaves publisher as a sources filter key, sort, and group_by untouched (gh #97)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'sources', filters: { publisher: 'P4310320990' }, sort: 'publisher' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('filter')).toBe('publisher:P4310320990');
      expect(lastFetchUrl().searchParams.get('sort')).toBe('publisher');
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      await service.analyze({ entityType: 'sources', groupBy: 'publisher' }, createMockContext());
      expect(lastFetchUrl().searchParams.get('group_by')).toBe('publisher');
    });

    it('fails open on an unmapped field name for an aliased entity type (gh #64)', async () => {
      // #17's rule: a miss passes through untranslated so upstream's 400 names the valid fields.
      const service = await getService();
      await service.search(
        { entityType: 'authors', select: ['id', 'display_name', 'h_indx'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,h_indx');
    });

    it('aliases a summary_stats leaf on a singleton id lookup too (gh #64)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'A1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search(
        { entityType: 'authors', id: 'A5022021627', select: ['h_index'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,summary_stats');
    });

    it('reconstructs abstract end-to-end when select uses the alias', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 1 },
            results: [
              {
                id: 'W1',
                display_name: 'Test',
                abstract_inverted_index: { Hello: [0], world: [1] },
              },
            ],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['id', 'display_name', 'abstract'] },
        createMockContext(),
      );
      expect(result.results[0]).toHaveProperty('abstract', 'Hello world');
      expect(result.results[0]).not.toHaveProperty('abstract_inverted_index');
    });
  });

  // --- Select widening and comma-joined names (gh #135) ---

  describe('translateSelect widening and splitting (gh #135)', () => {
    type Entity = Parameters<Awaited<ReturnType<typeof getService>>['search']>[0]['entityType'];

    /** The `select` the list request sent for `select` on `entityType`, or null when none was. */
    async function sentSelect(entityType: Entity, select: string[] | undefined) {
      const service = await getService();
      await service.search({ entityType, select }, createMockContext());
      return lastFetchUrl().searchParams.get('select');
    }

    /**
     * Characterization: what 0.11.0 sent for each select it accepted. A comma-free entry keeps
     * its bytes — `[""]` still sends a trailing empty name, `" doi"` its space — so every request
     * that worked unsplit is unchanged. The two default rows send the curated works default,
     * which carries retraction and pull status since gh #154.
     */
    const curatedWorks =
      'id,display_name,doi,publication_year,type,cited_by_count,is_retracted,is_pulled,pull_notice_works,open_access,primary_topic,primary_location,best_oa_location';
    it.each([
      [undefined, curatedWorks],
      [[], curatedWorks],
      [[''], 'id,display_name,'],
      [['doi'], 'id,display_name,doi'],
      [[' doi'], 'id,display_name, doi'],
      [
        ['year', 'authors', 'abstract'],
        'id,display_name,publication_year,authorships,abstract_inverted_index',
      ],
      [['author_list'], 'id,display_name,authorships'],
      [['doi,title'], 'id,display_name,doi,title'],
    ])('sends works select %j as 0.11.0 did', async (select, sent) => {
      expect(await sentSelect('works', select)).toBe(sent);
    });

    it.each(['is_oa', 'oa_status', 'oa_url', 'any_repository_has_fulltext'])(
      'widens works %s to open_access',
      async (leaf) => {
        expect(await sentSelect('works', [leaf])).toBe('id,display_name,open_access');
      },
    );

    it('sends open_access once for two leaves beside the parent itself', async () => {
      expect(await sentSelect('works', ['is_oa', 'oa_status', 'open_access'])).toBe(
        'id,display_name,open_access',
      );
    });

    it.each([
      ['works', ['primary_location.source.display_name'], 'id,display_name,primary_location'],
      ['works', ['authorships', 'authorships.author'], 'id,display_name,authorships'],
      ['works', ['authorships.institutions.country_code'], 'id,display_name,authorships'],
      ['works', ['open_access.is_oa'], 'id,display_name,open_access'],
      ['authors', ['summary_stats.h_index'], 'id,display_name,summary_stats'],
      [
        'authors',
        ['last_known_institutions.country_code'],
        'id,display_name,last_known_institutions',
      ],
      ['awards', ['funder.display_name'], 'id,display_name,funder'],
    ] as const)(
      'widens %s dotted select %j to its first segment',
      async (entityType, select, sent) => {
        expect(await sentSelect(entityType, [...select])).toBe(sent);
      },
    );

    /** Fail-open: what no rule maps keeps its name, so OpenAlex's 400 names it. */
    it.each([
      ['works', 'summary_stats.h_index', 'works carries no summary_stats'],
      ['works', 'foo.bar', 'no select field foo'],
      ['works', '.doi', 'an empty first segment'],
      ['works', 'constructor.name', 'a prototype member as first segment'],
      ['works', '__proto__.x', 'a prototype member as first segment'],
      ['authors', 'oa_works_count', 'authors carry no OA leaf map'],
      ['sources', 'is_oa', 'sources project is_oa themselves'],
      ['topics', 'h_index', 'topics carry no summary_stats'],
      ['institutions', 'is_oa', 'the open_access map is works-only'],
    ] as const)('passes %s %s through unchanged — %s', async (entityType, name, _why) => {
      expect(await sentSelect(entityType, [name])).toBe(`id,display_name,${name}`);
    });

    it.each([
      [['doi,abstract'], 'id,display_name,doi,abstract_inverted_index'],
      [[' doi , title '], 'id,display_name,doi,title'],
      [['doi,,title'], 'id,display_name,doi,title'],
      [['doi,title,', ',year'], 'id,display_name,doi,title,publication_year'],
      [['id, display_name, is_oa'], 'id,display_name,open_access'],
      [[','], 'id,display_name'],
      [['doi,*'], null],
    ])('splits comma-joined select %j before translating', async (select, sent) => {
      expect(await sentSelect('works', select)).toBe(sent);
    });

    it('reconstructs the abstract a comma-joined entry names', async () => {
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta: { count: 1, per_page: 25 },
            results: [
              { id: 'W1', display_name: 'T', doi: 'd', abstract_inverted_index: { Hi: [0] } },
            ],
          }),
      });
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['doi,abstract'] },
        createMockContext(),
      );
      expect(result.results[0]).toEqual({ id: 'W1', display_name: 'T', doi: 'd', abstract: 'Hi' });
    });

    /**
     * `author_list` reads the split names: named inside a comma-joined entry it is derived, and a
     * dotted `authorships.*` name keeps `authorships` beside it, as `authorships` does.
     */
    it.each([
      [['author_list', 'authorships.author'], true],
      [['author_list,authorships.author'], true],
      [['author_list', 'authorships'], true],
      [['doi,author_list'], false],
    ])('derives author_list for %j, keeping authorships: %s', async (select, keep) => {
      const authorships = [{ author: { id: 'A1', display_name: 'Ada', orcid: null } }];
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta: { count: 1, per_page: 25 },
            results: [{ id: 'W1', display_name: 'T', authorships }],
          }),
      });
      const service = await getService();
      const result = await service.search({ entityType: 'works', select }, createMockContext());
      expect(lastFetchUrl().searchParams.get('select')).toContain('authorships');
      const [record] = result.results;
      expect(record?.author_list).toEqual([{ id: 'A1', display_name: 'Ada', orcid: null }]);
      expect(record?.authorships === undefined).toBe(!keep);
    });

    it('widens and splits on a singleton id lookup too', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search(
        { entityType: 'works', id: 'W2626778328', select: ['is_oa,primary_location.source'] },
        createMockContext(),
      );
      expect(lastFetchUrl().pathname).toBe('/works/W2626778328');
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,open_access,primary_location',
      );
    });
  });

  describe('reportSelect (gh #135)', () => {
    async function report(entityType: EntityType, select: string[] | undefined) {
      const { reportSelect } = await import('@/services/openalex/openalex-service.js');
      return reportSelect(entityType, select);
    }

    it.each([
      ['omitted', undefined],
      ['empty', []],
      ['a blank name', ['']],
      ['plain fields', ['doi', 'title']],
      ['renames', ['year', 'authors', 'abstract', 'author_list']],
    ])('reports nothing for %s', async (_label, select) => {
      expect(await report('works', select)).toEqual({ splits: [], widenings: [] });
    });

    it('reports the sources publisher rename as nothing, and its summary_stats leaf', async () => {
      expect(await report('sources', ['publisher', 'h_index'])).toEqual({
        splits: [],
        widenings: [{ name: 'h_index', field: 'summary_stats' }],
      });
    });

    it('reports each widening once, in the order named, past the first nesting level', async () => {
      expect(
        await report('works', [
          'is_oa',
          'authorships.institutions.country_code',
          'is_oa',
          'primary_location.source.host_organization.display_name',
        ]),
      ).toEqual({
        splits: [],
        widenings: [
          { name: 'is_oa', field: 'open_access' },
          { name: 'authorships.institutions.country_code', field: 'authorships' },
          {
            name: 'primary_location.source.host_organization.display_name',
            field: 'primary_location',
          },
        ],
      });
    });

    it('reports each split entry once with its names, and widenings inside it', async () => {
      expect(await report('works', [' doi , is_oa ', 'doi', ' doi , is_oa ', ','])).toEqual({
        splits: [
          { entry: ' doi , is_oa ', names: ['doi', 'is_oa'] },
          { entry: ',', names: [] },
        ],
        widenings: [{ name: 'is_oa', field: 'open_access' }],
      });
    });

    it('reports no widening under `*`, which projects the whole record', async () => {
      expect(await report('works', ['*', 'is_oa'])).toEqual({ splits: [], widenings: [] });
      expect(await report('works', ['*,is_oa'])).toEqual({
        splits: [{ entry: '*,is_oa', names: ['*', 'is_oa'] }],
        widenings: [],
      });
    });

    it('agrees with the request: each reported field is what the projection sent', async () => {
      const select = ['is_oa,doi', 'authorships.author', 'summary_stats.h_index'];
      const { widenings } = await report('works', select);
      const service = await getService();
      await service.search({ entityType: 'works', select }, createMockContext());
      const sent = lastFetchUrl().searchParams.get('select')?.split(',') ?? [];
      for (const { field } of widenings) expect(sent).toContain(field);
      expect(sent).toContain('summary_stats.h_index');
    });
  });

  // --- Filter key translation (gh #17) ---

  describe('translateFilters', () => {
    function filterParam(): string {
      return lastFetchUrl().searchParams.get('filter') ?? '';
    }

    it('rewrites cited_works → cites for works', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { cited_works: 'W2741809807' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('cites:W2741809807');
    });

    /**
     * `JSON.parse` builds the filters the way a JSON-RPC argument arrives, keeping `__proto__` an
     * own key. The works alias map is a plain object literal, so these keys used to resolve to
     * inherited members and reach upstream as `function Object() { … }` or `[object Object]`.
     * (gh #93)
     */
    it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
      'passes a works filter key named %s through unchanged beside a real alias (gh #93)',
      async (key) => {
        const service = await getService();
        const filters = JSON.parse(`{${JSON.stringify(key)}:"x","year":"2024"}`) as Record<
          string,
          string
        >;
        await service.search({ entityType: 'works', filters }, createMockContext());
        expect(filterParam()).toBe(`${key}:x,publication_year:2024`);
      },
    );

    it('rewrites year → publication_year for works (range value passes through)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { year: '2020-2024' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('publication_year:2020-2024');
    });

    it('rewrites id → openalex when value is a bare OpenAlex ID', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { id: 'W2741809807' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('openalex:W2741809807');
    });

    it('rewrites id → openalex for pipe-joined OpenAlex IDs', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { id: 'W123|W456|W789' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('openalex:W123|W456|W789');
    });

    it('rewrites id → openalex when value is a URL-form OpenAlex ID', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { id: 'https://openalex.org/W2741809807' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('openalex:https://openalex.org/W2741809807');
    });

    it('rewrites id → openalex universally (works on non-works entities too)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'authors', filters: { id: 'A1234567890' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('openalex:A1234567890');
    });

    /**
     * Keywords have no `openalex` filter (`openalex:K1` is a 400), while `id:k1` matches the
     * keyword `https://openalex.org/keywords/k1`, so a keyword `id` goes out as written. (gh #144)
     */
    it.each(['K1', 'k1', 'K1|K2', 'https://openalex.org/K1'])(
      'keeps a keywords id filter %j under id, as written',
      async (value) => {
        const service = await getService();
        await service.search(
          { entityType: 'keywords', filters: { id: value } },
          createMockContext(),
        );
        expect(filterParam()).toBe(`id:${value}`);
      },
    );

    it('keeps a keywords id filter under id on the group_by path too', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        jsonResponse({ meta: { count: 1, groups_count: 1 }, group_by: [] }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'keywords', groupBy: 'works_count', filters: { id: 'K1' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('id:K1');
    });

    it('does not rewrite id when the value is not an OpenAlex ID (fail-open)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', filters: { id: 'not-an-openalex-id' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('id:not-an-openalex-id');
    });

    /**
     * Upstream's `openalex` filter accepts every spelling of an OpenAlex ID — record pages, API
     * URLs, `http://`, scheme-less, lowercase, and space-padded `|` segments — while `id` is no
     * filter at all. The key is rewritten; the value is forwarded exactly as given. (gh #99)
     */
    it.each([
      'https://openalex.org/works/W2741809807',
      'W2741809807|https://api.openalex.org/works/W3002222772',
      'http://openalex.org/W2741809807',
      'openalex.org/works/W2741809807',
      'w2741809807',
      'W2741809807| https://openalex.org/works/W3002222772',
    ])('rewrites id → openalex for %j and forwards the value unchanged (gh #99)', async (value) => {
      const service = await getService();
      await service.search({ entityType: 'works', filters: { id: value } }, createMockContext());
      expect(filterParam()).toBe(`openalex:${value}`);
    });

    it.each([
      ['a keyword URL', 'https://openalex.org/keywords/groundwater'],
      ['a path that is not an entity type', 'https://openalex.org/fields/17'],
      ['a look-alike host', 'https://notopenalex.org/works/W2741809807'],
      ['one non-ID segment among IDs', 'W2741809807|https://openalex.org/fields/17'],
    ])('leaves id unrewritten for %s (gh #99)', async (_label, value) => {
      const service = await getService();
      await service.search({ entityType: 'works', filters: { id: value } }, createMockContext());
      expect(filterParam()).toBe(`id:${value}`);
    });

    it('rewrites a URL-form id filter on the group_by path too (gh #99)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        jsonResponse({ meta: { count: 1, groups_count: 1 }, group_by: [] }),
      );
      const service = await getService();
      await service.analyze(
        {
          entityType: 'works',
          groupBy: 'publication_year',
          filters: { id: 'https://openalex.org/works/W2741809807' },
        },
        createMockContext(),
      );
      expect(filterParam()).toBe('openalex:https://openalex.org/works/W2741809807');
    });

    it('does not rewrite cited_works on non-works entities (fail-open to upstream)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'authors', filters: { cited_works: 'W123' } },
        createMockContext(),
      );
      expect(filterParam()).toBe('cited_works:W123');
    });

    it('passes canonical filter keys through unchanged', async () => {
      const service = await getService();
      await service.search(
        {
          entityType: 'works',
          filters: { publication_year: '2024', cites: 'W123', is_oa: 'true' },
        },
        createMockContext(),
      );
      const filter = filterParam();
      expect(filter).toContain('publication_year:2024');
      expect(filter).toContain('cites:W123');
      expect(filter).toContain('is_oa:true');
    });

    /**
     * An alias and its canonical name are two constraints, not one. Merging them into an object
     * dropped whichever arrived first, so JSON property order decided the result set while the
     * response echoed both. OpenAlex ANDs a repeated filter key, which is the semantics the
     * caller asked for and the one this tool documents ("AND across fields"). (gh #70)
     */
    describe('alias collisions preserve AND-conjunction (gh #70)', () => {
      function filterClauses(): string[] {
        return filterParam().split(',').filter(Boolean);
      }

      it.each([
        ['alias first', { year: '2020', publication_year: '2024' }],
        ['canonical first', { publication_year: '2024', year: '2020' }],
      ])('sends both years as an AND’d clause pair — %s', async (_label, filters) => {
        const service = await getService();
        await service.search({ entityType: 'works', filters }, createMockContext());

        expect(filterClauses().sort()).toEqual(['publication_year:2020', 'publication_year:2024']);
      });

      it.each([
        ['alias first', { cited_works: 'W1', cites: 'W2' }],
        ['canonical first', { cites: 'W2', cited_works: 'W1' }],
      ])('sends both citation constraints — %s', async (_label, filters) => {
        const service = await getService();
        await service.search({ entityType: 'works', filters }, createMockContext());

        expect(filterClauses().sort()).toEqual(['cites:W1', 'cites:W2']);
      });

      it.each([
        ['alias first', { id: 'W1', openalex: 'W2' }],
        ['canonical first', { openalex: 'W2', id: 'W1' }],
      ])('sends both OpenAlex-ID constraints — %s', async (_label, filters) => {
        const service = await getService();
        await service.search({ entityType: 'works', filters }, createMockContext());

        expect(filterClauses().sort()).toEqual(['openalex:W1', 'openalex:W2']);
      });

      it('deduplicates aliases resolving to an identical value', async () => {
        // Repeating one constraint changes nothing upstream, so one clause is the honest send.
        const service = await getService();
        await service.search(
          { entityType: 'works', filters: { year: '2020', publication_year: '2020' } },
          createMockContext(),
        );

        expect(filterClauses()).toEqual(['publication_year:2020']);
      });

      it('preserves the collision on the analyze path too', async () => {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
        );
        const service = await getService();
        await service.analyze(
          {
            entityType: 'works',
            groupBy: 'oa_status',
            filters: { year: '2020', publication_year: '2024' },
          },
          createMockContext(),
        );

        expect(filterClauses().sort()).toEqual(['publication_year:2020', 'publication_year:2024']);
      });

      it('leaves distinct canonical keys in caller order', async () => {
        const service = await getService();
        await service.search(
          { entityType: 'works', filters: { is_oa: 'true', year: '2020' } },
          createMockContext(),
        );

        expect(filterClauses()).toEqual(['is_oa:true', 'publication_year:2020']);
      });

      it('still rejects a comma in one of two clauses sharing a key', async () => {
        const service = await getService();
        await expect(
          service.search(
            { entityType: 'works', filters: { year: '2020', publication_year: '2021,2022' } },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          data: { reason: 'comma_in_filter_value', filterKey: 'publication_year' },
        });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });
    });

    it('also applies aliases on the analyze path', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze(
        {
          entityType: 'works',
          groupBy: 'oa_status',
          filters: { year: '2024', id: 'W123' },
        },
        createMockContext(),
      );
      const filter = filterParam();
      expect(filter).toContain('publication_year:2024');
      expect(filter).toContain('openalex:W123');
    });

    /**
     * Autocomplete reads its filters through the same translation search and group_by use: a key
     * alias, an `id` of OpenAlex IDs, and a range checked on the translated key. (gh #144)
     */
    describe('on autocomplete() (gh #144)', () => {
      it.each([
        ['works', { year: '2017' }, 'publication_year:2017'],
        ['works', { cited_works: 'W1' }, 'cites:W1'],
        ['works', { id: 'W2626778328' }, 'openalex:W2626778328'],
        ['works', { id: 'https://openalex.org/W1|w2' }, 'openalex:https://openalex.org/W1|w2'],
        ['works', { id: 'foo' }, 'id:foo'],
        ['works', { year: '>=2020' }, 'publication_year:2020-'],
        [
          'works',
          { year: '2020', publication_year: '2024' },
          'publication_year:2020,publication_year:2024',
        ],
        ['works', { cited_works: 'W1', cites: 'W1' }, 'cites:W1'],
        ['authors', { year: '2017', cited_works: 'W1' }, 'year:2017,cited_works:W1'],
        ['authors', { id: 'A1' }, 'openalex:A1'],
        ['keywords', { id: 'K1' }, 'id:K1'],
      ] as const)(
        'sends %s filters %j as %j, as search() does',
        async (entityType, filters, sent) => {
          const service = await getService();
          await service.autocomplete(
            { entityType, query: 'attention', filters },
            createMockContext(),
          );
          expect(lastFetchUrl().pathname).toBe(`/autocomplete/${entityType}`);
          expect(filterParam()).toBe(sent);
          await service.search({ entityType, filters }, createMockContext());
          expect(filterParam()).toBe(sent);
        },
      );

      it('refuses a reversed range on an aliased key before any request', async () => {
        const service = await getService();
        await expect(
          service.autocomplete(
            { entityType: 'works', query: 'attention', filters: { year: '2024..2020' } },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          data: { reason: 'invalid_range_in_filter_value', filterKey: 'publication_year' },
        });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });
    });
  });

  // --- Random sampling (gh #14) ---

  describe('sample and seed', () => {
    const sampleUrl = (): URL => findFetchUrl((u) => u.searchParams.has('sample'));
    const populationUrl = (): URL =>
      findFetchUrl((u) => !u.searchParams.has('sample') && u.searchParams.get('per_page') === '1');

    /**
     * OpenAlex pages a seeded draw with `page` + `per_page`, so the page size is the tool's
     * `per_page`, never pinned to `sample`. (gh #124)
     */
    it('sends sample with the caller per_page, not pinned to the sample size', async () => {
      const service = await getService();
      await service.search({ entityType: 'works', sample: 300, perPage: 100 }, createMockContext());
      const url = sampleUrl();
      expect(url.searchParams.get('sample')).toBe('300');
      expect(url.searchParams.get('per_page')).toBe('100');
    });

    it('sends page and seed on a seeded sample page, and never a cursor', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sample: 300, seed: '7', perPage: 100, page: 3 },
        createMockContext(),
      );
      const url = sampleUrl();
      expect(url.searchParams.get('page')).toBe('3');
      expect(url.searchParams.get('seed')).toBe('7');
      expect(url.searchParams.has('cursor')).toBe(false);
    });

    it('omits page and cursor on a first sample page', async () => {
      const service = await getService();
      await service.search({ entityType: 'works', sample: 5, perPage: 5 }, createMockContext());
      expect(sampleUrl().searchParams.has('cursor')).toBe(false);
      expect(sampleUrl().searchParams.has('page')).toBe(false);
    });

    it('passes seed when sample is set', async () => {
      const service = await getService();
      await service.search({ entityType: 'works', sample: 3, seed: 'abc' }, createMockContext());
      expect(sampleUrl().searchParams.get('seed')).toBe('abc');
    });

    it('keeps page, sample, and seed off the population lookup of a sample page', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sample: 300, seed: '7', perPage: 100, page: 2 },
        createMockContext(),
      );
      const head = populationUrl();
      expect(head.searchParams.has('page')).toBe(false);
      expect(head.searchParams.has('sample')).toBe(false);
      expect(head.searchParams.has('seed')).toBe(false);
      expect(head.searchParams.get('cursor')).toBe('*');
    });

    it('does not send sample/seed when sample is undefined', async () => {
      const service = await getService();
      await service.search({ entityType: 'works' }, createMockContext());
      const url = lastFetchUrl();
      expect(url.searchParams.has('sample')).toBe(false);
      expect(url.searchParams.has('seed')).toBe(false);
      expect(url.searchParams.get('cursor')).toBe('*');
    });

    it('issues a parallel population lookup so meta.count reports the true match count', async () => {
      vi.mocked(globalThis.fetch).mockImplementation((input) => {
        const url = new URL(input as string);
        const count = url.searchParams.has('sample') ? 5 : 1_234_567;
        return Promise.resolve(
          new Response(JSON.stringify({ meta: { count, per_page: count }, results: [] }), {
            status: 200,
          }),
        );
      });
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', sample: 5, filters: { publication_year: '2023' } },
        createMockContext(),
      );
      expect(result.meta.count).toBe(1_234_567);
      const head = populationUrl();
      expect(head.searchParams.get('filter')).toBe('publication_year:2023');
      expect(head.searchParams.get('cursor')).toBe('*');
      expect(head.searchParams.has('seed')).toBe(false);
    });

    /**
     * The tool rejects `sample` under semantic mode and alongside `sort` before the service is
     * reached; sampling under the two remaining modes keeps its population lookup. (gh #83, #85)
     */
    it.each([
      ['keyword', 'keyword', 'search'],
      ['exact', 'exact', 'search.exact'],
    ] as const)(
      'keeps the population lookup for a %s-mode sample',
      async (_label, searchMode, searchKey) => {
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const url = new URL(input as string);
          const count = url.searchParams.has('sample') ? 5 : 147_663;
          return Promise.resolve(
            new Response(JSON.stringify({ meta: { count, per_page: count }, results: [] }), {
              status: 200,
            }),
          );
        });
        const service = await getService();
        const result = await service.search(
          { entityType: 'works', query: 'groundwater recharge', searchMode, sample: 5, seed: '1' },
          createMockContext(),
        );

        expect(result.meta.count).toBe(147_663);
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
        const head = populationUrl();
        expect(head.searchParams.get(searchKey)).toBe('groundwater recharge');
        expect(head.searchParams.get('cursor')).toBe('*');
        expect(head.searchParams.has('sample')).toBe(false);
        expect(sampleUrl().searchParams.get(searchKey)).toBe('groundwater recharge');
      },
    );
  });

  // --- Required-field injection (regression: gh #11) ---

  describe('select required-field injection', () => {
    it('prepends id and display_name when caller-supplied select omits them (search path)', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'rag', select: ['doi', 'title', 'publication_year'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,doi,title,publication_year',
      );
    });

    it('prepends id and display_name on singleton id-lookup path', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test', doi: 'd' }), {
          status: 200,
        }),
      );
      const service = await getService();
      await service.search({ entityType: 'works', id: 'W1', select: ['doi'] }, createMockContext());
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,doi');
    });

    it('does not duplicate id or display_name when caller already includes them', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', select: ['id', 'display_name', 'doi'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,doi');
    });

    it('injects display_name when caller supplies only id', async () => {
      const service = await getService();
      await service.search({ entityType: 'authors', select: ['id', 'orcid'] }, createMockContext());
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,orcid');
    });
  });

  // --- author_list: a compact author array derived from authorships (gh #102) ---

  describe('author_list (gh #102)', () => {
    /**
     * Authorships shaped the ways OpenAlex returns them: a full entry, one with no ORCID key,
     * one with `orcid: null`, one whose `author` is missing outright, and a display name
     * carrying an HTML entity the provider-text pass decodes.
     */
    const upstreamAuthorships = [
      {
        author_position: 'first',
        author: {
          id: 'https://openalex.org/A5010999391',
          display_name: 'Shumin Ren',
          orcid: 'https://orcid.org/0000-0002-1376-1891',
        },
        institutions: [{ id: 'https://openalex.org/I1', display_name: 'Some University' }],
        raw_author_name: 'S. Ren',
      },
      { author_position: 'middle', author: { id: 'https://openalex.org/A2', display_name: 'B' } },
      {
        author_position: 'middle',
        author: { id: 'https://openalex.org/A3', display_name: 'Jos&eacute; Ruiz', orcid: null },
      },
      { author_position: 'last', institutions: [] },
    ];
    const expectedAuthorList = [
      {
        id: 'https://openalex.org/A5010999391',
        display_name: 'Shumin Ren',
        orcid: 'https://orcid.org/0000-0002-1376-1891',
      },
      { id: 'https://openalex.org/A2', display_name: 'B', orcid: null },
      { id: 'https://openalex.org/A3', display_name: 'José Ruiz', orcid: null },
      { id: null, display_name: null, orcid: null },
    ];
    const work = { id: 'https://openalex.org/W1', display_name: 'A work' };

    function serveWorks(results: Record<string, unknown>[]): void {
      routeFetch({
        '/works': () => jsonResponse({ meta: { count: results.length, per_page: 25 }, results }),
        '/works/W1': () => jsonResponse(results[0]),
      });
    }

    it('requests authorships and returns author_list in its place on a list search', async () => {
      serveWorks([{ ...work, authorships: upstreamAuthorships }]);
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['author_list'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,authorships');
      expect(result.results).toEqual([{ ...work, author_list: expectedAuthorList }]);
    });

    it('returns author_list in place of authorships on an id lookup', async () => {
      serveWorks([{ ...work, authorships: upstreamAuthorships }]);
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', id: 'W1', select: ['author_list'] },
        createMockContext(),
      );
      expect(lastFetchUrl().pathname).toBe('/works/W1');
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,authorships');
      expect(result.results).toEqual([{ ...work, author_list: expectedAuthorList }]);
    });

    it.each([['authorships'], ['authors']])(
      'returns author_list beside authorships from one upstream field when %s is selected too',
      async (alias) => {
        serveWorks([{ ...work, authorships: upstreamAuthorships }]);
        const service = await getService();
        const result = await service.search(
          { entityType: 'works', select: ['author_list', alias, 'doi'] },
          createMockContext(),
        );
        expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,authorships,doi');
        const [record] = result.results;
        expect(record?.author_list).toEqual(expectedAuthorList);
        expect(record?.authorships).toHaveLength(upstreamAuthorships.length);
      },
    );

    it('returns author_list beside the full record for ["*", "author_list"]', async () => {
      serveWorks([{ ...work, authorships: upstreamAuthorships, doi: 'https://doi.org/10.1/x' }]);
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['*', 'author_list'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.has('select')).toBe(false);
      expect(result.results[0]).toMatchObject({ author_list: expectedAuthorList });
      expect(result.results[0]?.authorships).toHaveLength(upstreamAuthorships.length);
    });

    it.each([
      ['the default projection', undefined],
      ['["*"]', ['*']],
      ['an explicit authorships', ['authorships']],
    ])('adds no author_list under %s', async (_label, select) => {
      serveWorks([{ ...work, authorships: upstreamAuthorships }]);
      const service = await getService();
      const result = await service.search({ entityType: 'works', select }, createMockContext());
      expect(result.results[0]).not.toHaveProperty('author_list');
      expect(lastFetchUrl().searchParams.get('select') ?? '').not.toContain('author_list');
    });

    it('returns an empty author_list for an empty authorships array', async () => {
      serveWorks([{ ...work, authorships: [] }]);
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['author_list'] },
        createMockContext(),
      );
      expect(result.results).toEqual([{ ...work, author_list: [] }]);
    });

    it('derives no author_list from a record OpenAlex returned without authorships', async () => {
      serveWorks([work]);
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['author_list'] },
        createMockContext(),
      );
      expect(result.results).toEqual([work]);
    });

    it('derives author_list and abstract on one record', async () => {
      serveWorks([
        {
          ...work,
          authorships: upstreamAuthorships.slice(0, 1),
          abstract_inverted_index: { Hello: [0], world: [1] },
        },
      ]);
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', select: ['abstract', 'author_list'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe(
        'id,display_name,abstract_inverted_index,authorships',
      );
      expect(result.results).toEqual([
        { ...work, abstract: 'Hello world', author_list: expectedAuthorList.slice(0, 1) },
      ]);
    });

    it.each(['authors', 'sources', 'topics'] as const)(
      'forwards author_list untranslated on %s, where upstream rejects it',
      async (entityType) => {
        const service = await getService();
        await service.search({ entityType, select: ['author_list'] }, createMockContext());
        expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,author_list');
      },
    );
  });

  // --- Curated default + full-record opt-out (gh #29) ---

  describe('curated default on id lookups (gh #29)', () => {
    it('applies the curated DEFAULT_SELECT to a bare id lookup', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search({ entityType: 'works', id: 'W1' }, createMockContext());

      const select = lastFetchUrl().searchParams.get('select');
      expect(select).not.toBeNull();
      const fields = new Set(select?.split(','));
      for (const field of DEFAULT_SELECT.works) expect(fields.has(field)).toBe(true);
    });

    it('omits select for a full-record id lookup via ["*"]', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search({ entityType: 'works', id: 'W1', select: ['*'] }, createMockContext());
      expect(lastFetchUrl().searchParams.has('select')).toBe(false);
    });

    it('omits select for a full-record search via ["*"]', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'climate', select: ['*'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.has('select')).toBe(false);
    });

    it('treats select: [] as no preference — curated default, not the full record', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search({ entityType: 'works', id: 'W1', select: [] }, createMockContext());
      expect(lastFetchUrl().searchParams.has('select')).toBe(true);
    });
  });

  // --- Works status, topic keywords, institution status in the defaults (gh #153, #154, #156) ---

  describe('default projections on searches and id lookups (gh #153, #154, #156)', () => {
    const WORKS =
      'id,display_name,doi,publication_year,type,cited_by_count,is_retracted,is_pulled,pull_notice_works,open_access,primary_topic,primary_location,best_oa_location';
    const TOPICS = 'id,display_name,description,subfield,field,domain,works_count,cited_by_count';
    const INSTITUTIONS = 'id,display_name,ror,country_code,type,status,works_count,cited_by_count';

    it.each([
      ['works', undefined, WORKS],
      ['works', 'W2905407753', WORKS],
      ['topics', undefined, TOPICS],
      ['topics', 'T10048', TOPICS],
      ['institutions', undefined, INSTITUTIONS],
      ['institutions', 'I114531698', INSTITUTIONS],
    ] as const)('sends the %s default (id %s) without a select', async (entityType, id, sent) => {
      routeFetch({
        [`/${entityType}`]: () => jsonResponse({ meta: { count: 0, per_page: 25 }, results: [] }),
        ...(id && { [`/${entityType}/${id}`]: () => jsonResponse({ id, display_name: 'Test' }) }),
      });
      const service = await getService();
      await service.search({ entityType, ...(id && { id }) }, createMockContext());

      expect(lastFetchUrl().pathname).toBe(id ? `/${entityType}/${id}` : `/${entityType}`);
      expect(lastFetchUrl().searchParams.get('select')).toBe(sent);
    });

    it('still returns topic keywords to a select naming them', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'topics', query: 'groundwater', select: ['keywords'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,keywords');
    });
  });

  // --- best_oa_location in the default works projection (gh #79) ---

  describe('default works projection carries best_oa_location (gh #79)', () => {
    /** Fields projected by the default works request, as OpenAlex receives them. */
    function defaultWorksSelect(): string[] {
      return lastFetchUrl().searchParams.get('select')?.split(',') ?? [];
    }

    it('projects best_oa_location on a default works search', async () => {
      const service = await getService();
      await service.search({ entityType: 'works', query: 'groundwater' }, createMockContext());
      expect(defaultWorksSelect()).toContain('best_oa_location');
    });

    it('projects best_oa_location on a default works id lookup', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Test' }), { status: 200 }),
      );
      const service = await getService();
      await service.search({ entityType: 'works', id: 'W1' }, createMockContext());
      expect(defaultWorksSelect()).toContain('best_oa_location');
    });

    it('leaves every other entity type default projection untouched', async () => {
      const service = await getService();
      for (const entityType of ['authors', 'sources', 'institutions', 'topics'] as const) {
        await service.search({ entityType }, createMockContext());
        expect(defaultWorksSelect(), `${entityType} gained a works-only field`).not.toContain(
          'best_oa_location',
        );
      }
    });

    it('does not add best_oa_location when the caller supplies an explicit select', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', select: ['id', 'display_name', 'doi'] },
        createMockContext(),
      );
      expect(defaultWorksSelect()).toEqual(['id', 'display_name', 'doi']);
    });

    /**
     * A repository-hosted green-OA copy is where `best_oa_location` differs from
     * `primary_location` — the readable PDF lives at the repository, not the publisher.
     * `pdf_url: null` is upstream data and is passed through, never synthesized.
     */
    it('passes a green-OA best_oa_location through the response unchanged', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 1, per_page: 25 },
            results: [
              {
                id: 'W1',
                display_name: 'A green-OA paper',
                primary_location: { pdf_url: null, source: { display_name: 'Elsevier BV' } },
                best_oa_location: {
                  pdf_url: 'https://repo.example.org/paper.pdf',
                  license: 'cc-by',
                  version: 'acceptedVersion',
                  source: { display_name: 'Institutional Repository' },
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.search({ entityType: 'works' }, createMockContext());

      expect(result.results[0]?.best_oa_location).toEqual({
        pdf_url: 'https://repo.example.org/paper.pdf',
        license: 'cc-by',
        version: 'acceptedVersion',
        source: { display_name: 'Institutional Repository' },
      });
    });
  });

  /**
   * A reranked page costs twice what the search does, so the parameter goes out only when a caller
   * set it, and never on a lookup. What each `select` sends beside it is tabled in the search
   * tool's suite. (gh #194)
   */
  describe('rerank (gh #194)', () => {
    const answer = (meta: Record<string, unknown>) =>
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta: { count: 2, per_page: 25, next_cursor: null, ...meta },
            results: [{ id: 'https://openalex.org/W1', display_name: 'One', rerank_score: 0.96 }],
          }),
      });

    it.each([
      ['a reranked page', { reranked: true }, { reranked: true }],
      [
        'a page it did not rerank',
        { reranked: false, rerank_reason: 'past_window' },
        { reranked: false, rerank_reason: 'past_window' },
      ],
      ['a page it says nothing of', {}, {}],
      ['a value of another type', { reranked: 'yes', rerank_reason: 3 }, {}],
      ['a reason of another type', { reranked: false, rerank_reason: null }, { reranked: false }],
      ['a reason with no answer', { rerank_reason: 'past_window' }, {}],
    ])('returns what OpenAlex said of %s', async (_label, sent, returned) => {
      answer(sent);
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', query: 'kelp', rerank: true },
        createMockContext(),
      );

      expect(lastFetchUrl().searchParams.get('rerank')).toBe('true');
      expect(result.meta).toStrictEqual({ count: 2, per_page: 25, next_cursor: null, ...returned });
      expect(result.results[0]?.rerank_score).toBe(0.96);
    });

    it.each([
      ['left out', {}],
      ['false', { rerank: false }],
      ['true on an id lookup', { rerank: true, id: 'W1' }],
    ])('is not sent when %s, and adds nothing to select', async (_label, params) => {
      routeFetch({
        '/works': () =>
          jsonResponse({ meta: { count: 0, per_page: 25, next_cursor: null }, results: [] }),
        '/works/W1': () => jsonResponse({ id: 'https://openalex.org/W1', display_name: 'One' }),
      });
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'kelp', select: ['doi'], ...params },
        createMockContext(),
      );

      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
      expect(lastFetchUrl().searchParams.has('rerank')).toBe(false);
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,doi');
    });
  });

  /**
   * OpenAlex's default works view leaves out the expansion corpus, pulled works, and components
   * of other works; `corpus`, `include_pulled`, and `include_parts` widen it. Each is sent only
   * when set, `false` included, so a request setting none is the URL it always was. (gh #149)
   */
  describe('works view parameters (gh #149)', () => {
    /** Every request's query string, credentials dropped, in the order they were sent. */
    const sentQueries = () =>
      vi.mocked(globalThis.fetch).mock.calls.map(([input]) => {
        const params = new URL(String(input)).searchParams;
        params.delete('api_key');
        params.delete('mailto');
        return params.toString();
      });

    describe('omitted: the request is unchanged', () => {
      it('sends a filtered, sorted works list as before', async () => {
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            query: 'kelp',
            filters: { publication_year: '2020' },
            sort: '-cited_by_count',
            select: ['doi'],
            perPage: 5,
          },
          createMockContext(),
        );
        expect(sentQueries()).toEqual([
          'search=kelp&filter=publication_year%3A2020&sort=cited_by_count%3Adesc&select=id%2Cdisplay_name%2Cdoi&per_page=5&cursor=*',
        ]);
      });

      it('sends a semantic page as before', async () => {
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            query: 'kelp forests',
            searchMode: 'semantic',
            select: ['doi'],
            perPage: 10,
            page: 2,
          },
          createMockContext(),
        );
        expect(sentQueries()).toEqual([
          'search.semantic=kelp+forests&select=id%2Cdisplay_name%2Cdoi&per_page=10&page=2',
        ]);
      });

      it('sends a seeded sample page and its population request as before', async () => {
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            filters: { type: 'dataset' },
            select: ['doi'],
            perPage: 20,
            sample: 40,
            seed: '7',
            page: 2,
          },
          createMockContext(),
        );
        expect(sentQueries().sort()).toEqual([
          'filter=type%3Adataset&select=id%2Cdisplay_name%2Cdoi&per_page=1&cursor=*',
          'filter=type%3Adataset&select=id%2Cdisplay_name%2Cdoi&per_page=20&sample=40&seed=7&page=2',
        ]);
      });

      it('sends a by-ID lookup as before', async () => {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          jsonResponse({ id: 'https://openalex.org/W2741809807', display_name: 'A work' }),
        );
        const service = await getService();
        await service.search(
          { entityType: 'works', id: 'W2741809807', select: ['doi'] },
          createMockContext(),
        );
        expect(sentQueries()).toEqual(['select=id%2Cdisplay_name%2Cdoi']);
      });

      it('sends a group_by and a key walk as before', async () => {
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(jsonResponse({ meta: { count: 3 }, group_by: [] })),
        );
        const service = await getService();
        await service.analyze(
          { entityType: 'works', groupBy: 'type', filters: { is_oa: 'true' }, perPage: 50 },
          createMockContext(),
        );
        await service.analyze(
          { entityType: 'works', groupBy: 'publication_year', order: 'key', cursor: '*' },
          createMockContext(),
        );
        expect(sentQueries()).toEqual([
          'group_by=type&filter=is_oa%3Atrue&per_page=50',
          'group_by=publication_year&cursor=*',
        ]);
      });
    });

    describe('set: each is sent as written, false included', () => {
      const views = [
        [{ corpus: 'core' }, 'corpus=core'],
        [{ corpus: 'expansion' }, 'corpus=expansion'],
        [{ corpus: 'all' }, 'corpus=all'],
        [{ includePulled: true }, 'include_pulled=true'],
        [{ includePulled: false }, 'include_pulled=false'],
        [{ includeParts: true }, 'include_parts=true'],
        [{ includeParts: false }, 'include_parts=false'],
        [
          { includeParts: true, includePulled: false, corpus: 'all' },
          'corpus=all&include_pulled=false&include_parts=true',
        ],
      ] as const;

      it.each(views)('sends %j on a works list, after the filter', async (view, onWire) => {
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            query: 'kelp',
            filters: { publication_year: '2020' },
            select: ['doi'],
            perPage: 5,
            ...view,
          },
          createMockContext(),
        );
        expect(sentQueries()).toEqual([
          `search=kelp&filter=publication_year%3A2020&${onWire}&select=id%2Cdisplay_name%2Cdoi&per_page=5&cursor=*`,
        ]);
      });

      it.each(views)('sends %j on a group_by, after the filter', async (view, onWire) => {
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(jsonResponse({ meta: { count: 3 }, group_by: [] })),
        );
        const service = await getService();
        await service.analyze(
          { entityType: 'works', groupBy: 'type', filters: { is_oa: 'true' }, ...view },
          createMockContext(),
        );
        expect(sentQueries()).toEqual([`group_by=type&filter=is_oa%3Atrue&${onWire}`]);
      });

      it('sends the view on a semantic page', async () => {
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            query: 'kelp forests',
            searchMode: 'semantic',
            select: ['doi'],
            perPage: 10,
            corpus: 'expansion',
          },
          createMockContext(),
        );
        expect(sentQueries()).toEqual([
          'search.semantic=kelp+forests&corpus=expansion&select=id%2Cdisplay_name%2Cdoi&per_page=10',
        ]);
      });

      it('carries the view onto the population request, so meta.count counts the same view', async () => {
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const url = new URL(String(input));
          const count = url.searchParams.has('sample') ? 20 : 78_054_649;
          return Promise.resolve(jsonResponse({ meta: { count, per_page: 20 }, results: [] }));
        });
        const service = await getService();
        const result = await service.search(
          {
            entityType: 'works',
            filters: { type: 'dataset' },
            select: ['doi'],
            perPage: 20,
            sample: 20,
            seed: '7',
            corpus: 'all',
            includePulled: true,
          },
          createMockContext(),
        );
        expect(result.meta.count).toBe(78_054_649);
        expect(sentQueries().sort()).toEqual([
          'filter=type%3Adataset&corpus=all&include_pulled=true&select=id%2Cdisplay_name%2Cdoi&per_page=1&cursor=*',
          'filter=type%3Adataset&corpus=all&include_pulled=true&select=id%2Cdisplay_name%2Cdoi&per_page=20&sample=20&seed=7',
        ]);
      });

      it('leaves a by-ID lookup as it was: a single work answers under any view', async () => {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          jsonResponse({
            id: 'https://openalex.org/W7071374342',
            display_name: 'An expansion work',
          }),
        );
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            id: 'W7071374342',
            select: ['doi'],
            corpus: 'all',
            includePulled: true,
            includeParts: false,
          },
          createMockContext(),
        );
        expect(sentQueries()).toEqual(['select=id%2Cdisplay_name%2Cdoi']);
      });
    });
  });

  // --- Search params ---

  describe('search', () => {
    it('sets search param for keyword mode', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'climate', searchMode: 'keyword' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('search')).toBe('climate');
    });

    it('sets search.exact for exact mode', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'climate change', searchMode: 'exact' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('search.exact')).toBe('climate change');
    });

    it('sets search.semantic for semantic mode', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'effects of warming', searchMode: 'semantic' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('search.semantic')).toBe('effects of warming');
    });

    /**
     * Semantic search pages with `page`; OpenAlex rejects a cursor on `search.semantic`
     * outright, so the two never ride together on the wire. (gh #71)
     */
    describe('semantic pagination (gh #71)', () => {
      it('forwards page and sends no cursor in semantic mode', async () => {
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            query: 'estimating groundwater recharge',
            searchMode: 'semantic',
            perPage: 3,
            page: 2,
          },
          createMockContext(),
        );

        const url = lastFetchUrl();
        expect(url.searchParams.get('page')).toBe('2');
        expect(url.searchParams.get('per_page')).toBe('3');
        expect(url.searchParams.get('cursor')).toBeNull();
      });

      it('reaches the last candidate page with no cursor appearing', async () => {
        const service = await getService();
        await service.search(
          {
            entityType: 'works',
            query: 'estimating groundwater recharge',
            searchMode: 'semantic',
            perPage: 3,
            page: 17,
          },
          createMockContext(),
        );

        const url = lastFetchUrl();
        expect(url.searchParams.get('page')).toBe('17');
        expect(url.searchParams.get('cursor')).toBeNull();
      });

      it('sends neither page nor cursor when semantic mode omits page', async () => {
        const service = await getService();
        await service.search(
          { entityType: 'works', query: 'estimating groundwater recharge', searchMode: 'semantic' },
          createMockContext(),
        );

        const url = lastFetchUrl();
        expect(url.searchParams.get('page')).toBeNull();
        expect(url.searchParams.get('cursor')).toBeNull();
      });

      it.each(['keyword', 'exact'] as const)(
        'opens a cursor traversal for %s mode and sends no page',
        async (searchMode) => {
          const service = await getService();
          await service.search(
            { entityType: 'works', query: 'groundwater', searchMode },
            createMockContext(),
          );

          const url = lastFetchUrl();
          expect(url.searchParams.get('cursor')).toBe('*');
          expect(url.searchParams.get('page')).toBeNull();
        },
      );

      it('forwards a caller cursor unchanged on a non-semantic continuation', async () => {
        const service = await getService();
        await service.search(
          { entityType: 'works', query: 'groundwater', searchMode: 'keyword', cursor: 'page-two' },
          createMockContext(),
        );

        expect(lastFetchUrl().searchParams.get('cursor')).toBe('page-two');
      });
    });

    it('passes select as comma-joined string', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', select: ['id', 'display_name', 'doi'] },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,doi');
    });

    it('passes sort and pagination params', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sort: '-cited_by_count', perPage: 10, cursor: 'abc' },
        createMockContext(),
      );
      const url = lastFetchUrl();
      expect(url.searchParams.get('sort')).toBe('cited_by_count:desc');
      expect(url.searchParams.get('per_page')).toBe('10');
      expect(url.searchParams.get('cursor')).toBe('abc');
    });

    it('passes a bare sort field unchanged (ascending default)', async () => {
      const service = await getService();
      await service.search({ entityType: 'works', sort: 'publication_date' }, createMockContext());
      expect(lastFetchUrl().searchParams.get('sort')).toBe('publication_date');
    });

    it('coerces bare relevance_score to descending', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'climate', sort: 'relevance_score' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe('relevance_score:desc');
    });

    it('passes -relevance_score as relevance_score:desc', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'climate', sort: '-relevance_score' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe('relevance_score:desc');
    });

    // --- Multi-key sort normalization (gh #52) ---

    it('moves :desc onto the dash-prefixed key, not the last key, in a multi-key sort', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sort: '-publication_year,cited_by_count' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe('publication_year:desc,cited_by_count');
    });

    it('normalizes a descending marker on a non-leading key', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sort: 'publication_year,-cited_by_count' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe('publication_year,cited_by_count:desc');
    });

    it('normalizes every dash-prefixed key independently', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sort: '-publication_year,-cited_by_count' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe(
        'publication_year:desc,cited_by_count:desc',
      );
    });

    it('leaves an already-suffixed key alone while normalizing its dash-prefixed sibling', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sort: 'publication_year:desc,-cited_by_count' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe(
        'publication_year:desc,cited_by_count:desc',
      );
    });

    it('coerces a bare relevance_score key inside a multi-key sort', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', query: 'climate', sort: 'relevance_score,-publication_year' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe(
        'relevance_score:desc,publication_year:desc',
      );
    });

    it('tolerates whitespace around comma-separated sort keys', async () => {
      const service = await getService();
      await service.search(
        { entityType: 'works', sort: '-publication_year, cited_by_count' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('sort')).toBe('publication_year:desc,cited_by_count');
    });

    it('omits the sort param when no sort is provided', async () => {
      const service = await getService();
      await service.search({ entityType: 'works' }, createMockContext());
      expect(lastFetchUrl().searchParams.has('sort')).toBe(false);
    });

    // --- Untitled records (gh #51) ---

    it('passes a null display_name through untouched instead of rejecting the record', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            id: 'https://openalex.org/W4235673932',
            display_name: null,
            title: null,
            type: 'paratext',
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', id: 'W4235673932' },
        createMockContext(),
      );

      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toHaveProperty('display_name', null);
      expect(result.results[0]).toHaveProperty('type', 'paratext');
    });

    it('keeps sibling records on a page containing an untitled one', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 2, per_page: 25 },
            results: [
              { id: 'W4235673932', display_name: null },
              { id: 'W2741809807', display_name: 'A Titled Paper' },
            ],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', filters: { openalex: 'W4235673932|W2741809807' } },
        createMockContext(),
      );

      expect(result.results.map((r) => r.display_name)).toEqual([null, 'A Titled Paper']);
    });

    it('wraps single entity in standard response shape', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ id: 'W1', display_name: 'Solo Paper' }), { status: 200 }),
      );
      const service = await getService();
      const result = await service.search({ entityType: 'works', id: 'W1' }, createMockContext());

      expect(result.meta).toEqual({ count: 1, per_page: 1, next_cursor: null });
      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toHaveProperty('display_name', 'Solo Paper');
    });
  });

  // --- Analyze ---

  describe('analyze', () => {
    it('preserves a required null language label before tool output validation (gh #119)', async () => {
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta: { count: 58044, groups_count: 1 },
            group_by: [
              { key: 'https://openalex.org/languages/ceb', key_display_name: null, count: 58044 },
            ],
          }),
      });
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'language', filters: { language: 'ceb' }, perPage: 2 },
        createMockContext(),
      );
      expect(result.groups).toEqual([
        { key: 'https://openalex.org/languages/ceb', key_display_name: null, count: 58044 },
      ]);
      expect(result.meta).toEqual({ count: 58044, groups_count: 1, next_cursor: null });
      expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
    });

    it('sets group_by param', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 100 },
            group_by: [{ key: '2024', key_display_name: '2024', count: 50 }],
          }),
          { status: 200 },
        ),
      );
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year' },
        createMockContext(),
      );

      expect(lastFetchUrl().searchParams.get('group_by')).toBe('publication_year');
      expect(result.groups).toHaveLength(1);
      expect(result.meta.count).toBe(100);
    });

    /**
     * `authorships.countries` counts only each work's first 100 authorships; its full-count
     * counterpart `authorships.institutions.country_code` counts them all and carries no notice.
     */
    it.each([
      ['authorships.countries', true],
      ['authorships.institutions.country_code', false],
    ] as const)(
      'grouped by %s, discloses the first-100 cap on both tool surfaces: %s (gh #91)',
      async (groupBy, discloses) => {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(
            JSON.stringify({
              meta: { count: 1 },
              group_by: [
                {
                  key: 'https://openalex.org/countries/US',
                  key_display_name: 'United States',
                  count: 1,
                },
              ],
            }),
            { status: 200 },
          ),
        );
        await getService();
        const { analyzeTrendsTool } = await import(
          '@/mcp-server/tools/definitions/analyze-trends.tool.js'
        );

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: groupBy,
          filters: { openalex: 'W1858542512' },
        });

        expect(result.isError).toBeFalsy();
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(lastFetchUrl().searchParams.get('group_by')).toBe(groupBy);
        const { notice } = result.structuredContent as { notice?: string };
        const text = (result.content ?? [])
          .map((block) => ('text' in block ? block.text : ''))
          .join('\n');
        if (discloses) {
          for (const surface of [notice ?? '', text]) {
            expect(surface).toMatch(/first 100 authorships/);
            expect(surface).toContain('authorships.institutions.country_code');
          }
        } else {
          expect(notice).toBeUndefined();
          expect(text).not.toMatch(/first 100/);
        }
      },
    );

    it('appends :include_unknown when requested', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'works', groupBy: 'oa_status', includeUnknown: true },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('group_by')).toBe('oa_status:include_unknown');
    });

    /**
     * A response carrying no `group_by` key at all is OpenAlex's plain list shape — the
     * aggregation never ran. Folding it into `groups: []` reported a successful aggregation
     * with nothing in it, which reads as "the filters matched nothing to group". (gh #69)
     */
    it('throws rather than reporting an empty aggregation when group_by is absent (gh #69)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 327790539 }, results: [] }), { status: 200 }),
      );
      const service = await getService();

      await expect(
        service.analyze({ entityType: 'works', groupBy: 'type' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_missing_group_by' },
      });
    });

    it('carries the caller contract recovery on a missing-aggregation response (gh #69)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 1 }, results: [] }), { status: 200 }),
      );
      const service = await getService();

      await expect(
        failThroughContract(
          [
            {
              reason: 'upstream_missing_group_by',
              code: JsonRpcErrorCode.ServiceUnavailable,
              when: 'the response carried no aggregation',
              recovery: 'DISTINCTIVE_GROUP_BY_HINT retry, then check the group_by field.',
            },
          ],
          (ctx) => service.analyze({ entityType: 'works', groupBy: 'type' }, ctx),
        ),
      ).resolves.toMatchObject({
        data: {
          reason: 'upstream_missing_group_by',
          recovery: { hint: expect.stringContaining('DISTINCTIVE_GROUP_BY_HINT') },
        },
      });
    });

    it('still reports an empty aggregation when upstream returns an empty group_by array', async () => {
      // A present-but-empty array is honest data: the filters matched nothing to group.
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'type' },
        createMockContext(),
      );
      expect(result.groups).toEqual([]);
      expect(result.meta.groups_count).toBe(0);
    });

    it('forwards per_page when provided', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'works', groupBy: 'type', perPage: 10 },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('per_page')).toBe('10');
    });

    it('omits per_page when not provided', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze({ entityType: 'works', groupBy: 'type' }, createMockContext());
      expect(lastFetchUrl().searchParams.has('per_page')).toBe(false);
    });

    // --- cursor / sort-order fix (gh #37) ---

    it('omits cursor on the first page (count-desc default)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'works', groupBy: 'primary_topic.field.id' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
    });

    it('sends cursor=* when order is "key" (key-asc enumeration first page)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'works', groupBy: 'primary_topic.field.id', order: 'key' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('cursor')).toBe('*');
    });

    it('forwards an explicit cursor on subsequent pages regardless of order', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'works', groupBy: 'primary_topic.field.id', cursor: 'abc123' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.get('cursor')).toBe('abc123');
    });

    it('omits cursor for boolean fields even with order: "key" (upstream rejects cursor on boolean fields)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze(
        { entityType: 'works', groupBy: 'is_oa', order: 'key' },
        createMockContext(),
      );
      expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
    });

    it('omits cursor for boolean fields in count-desc mode', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.analyze({ entityType: 'works', groupBy: 'is_retracted' }, createMockContext());
      expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
    });

    /**
     * Every groupable true/false field OpenAlex served on 2026-10-28, each confirmed to answer
     * `cursor=*` with "Cannot use cursor pagination when grouping fields that return true or
     * false." (gh #123). The rule is a dotted segment starting `is_` or `has_`, plus two named
     * fields that carry neither prefix.
     */
    const BOOLEAN_GROUP_BY_FIELDS_LIVE = {
      works: [
        'authorships.institutions.is_global_south',
        'authorships.is_corresponding',
        'best_oa_location.is_accepted',
        'best_oa_location.is_oa',
        'best_oa_location.is_published',
        'best_oa_location.source.is_in_doaj',
        'best_oa_location.source.is_oa',
        'citation_normalized_percentile.is_in_top_10_percent',
        'citation_normalized_percentile.is_in_top_1_percent',
        'has_abstract',
        'has_content.grobid_xml',
        'has_content.pdf',
        'has_doi',
        'has_fulltext',
        'has_oa_accepted_or_published_version',
        'has_oa_submitted_version',
        'has_old_authors',
        'has_orcid',
        'has_pdf_url',
        'has_pmcid',
        'has_pmid',
        'has_raw_affiliation_strings',
        'has_references',
        'institutions.is_global_south',
        'is_corresponding',
        'is_oa',
        'is_paratext',
        'is_retracted',
        'is_xpac',
        'locations.is_accepted',
        'locations.is_oa',
        'locations.is_published',
        'locations.source.has_issn',
        'locations.source.is_core',
        'locations.source.is_in_doaj',
        'locations.source.is_oa',
        'open_access.is_oa',
        'primary_location.is_accepted',
        'primary_location.is_oa',
        'primary_location.is_published',
        'primary_location.source.has_issn',
        'primary_location.source.is_core',
        'primary_location.source.is_in_doaj',
        'primary_location.source.is_oa',
        'mag_only',
        'open_access.any_repository_has_fulltext',
      ],
      authors: ['has_orcid', 'last_known_institutions.is_global_south'],
      sources: [
        'has_issn',
        'is_core',
        'is_global_south',
        'is_high_oa_rate',
        'is_in_doaj',
        'is_oa',
        'is_ojs',
      ],
      institutions: ['has_ror', 'is_global_south', 'is_super_system'],
      funders: ['is_global_south'],
      awards: ['has_parent_award', 'has_recipient_country', 'research_scope.is_research'],
    };
    const BOOLEAN_FIELD_CASES = Object.entries(BOOLEAN_GROUP_BY_FIELDS_LIVE).flatMap(
      ([entityType, fields]) => fields.map((field) => [entityType, field] as const),
    );

    it.each(BOOLEAN_FIELD_CASES)(
      'reads %s group_by %s as boolean, bare and with :include_unknown (gh #123)',
      async (_entityType, field) => {
        const { isBooleanGroupBy } = await import('@/services/openalex/group-by.js');
        expect(isBooleanGroupBy(field)).toBe(true);
        expect(isBooleanGroupBy(`${field}:include_unknown`)).toBe(true);
        expect(isBooleanGroupBy(`${field}:known`)).toBe(true);
      },
    );

    /**
     * A single boolean or fixed-bucket field comes back whole whatever `per_page` says — `is_oa`,
     * `has_doi`, `mag_only`, `version`, and the continent fields were each sent a `per_page` of 1
     * or 2 and returned every bucket (live, 2026-12-14) — so no group is omitted. (gh #164)
     */
    it.each([
      ['is_oa', true],
      ['mag_only:include_unknown', true],
      ['version', true],
      ['best_open_version:include_unknown', true],
      ['recipient_countries.continent', true],
      ['type', false],
      ['publication_year:include_unknown', false],
      ['primary_location.version', false],
      ['is_oa,type', false],
      ['version,version', false],
    ])('reads whether one page holds every group of %s as %s (gh #164)', async (groupBy, every) => {
      const { parseGroupBy, returnsEveryGroup } = await import('@/services/openalex/group-by.js');
      expect(returnsEveryGroup(parseGroupBy(groupBy, false))).toBe(every);
    });

    it('reads the :include_unknown suffix in any letter case, as OpenAlex does', async () => {
      const { parseGroupBy } = await import('@/services/openalex/group-by.js');
      expect(parseGroupBy('language:INCLUDE_UNKNOWN,type', false)).toEqual([
        { field: 'language', includeUnknown: true },
        { field: 'type', includeUnknown: false },
      ]);
    });

    it.each([
      'publication_year',
      'primary_topic.field.id',
      'oa_status',
      'apc_paid.value_usd',
      'authorships.institutions.country_code',
      'type',
      'funder.id',
      'start_year',
    ])('reads %s as non-boolean (gh #123)', async (field) => {
      const { isBooleanGroupBy } = await import('@/services/openalex/group-by.js');
      expect(isBooleanGroupBy(field)).toBe(false);
      expect(isBooleanGroupBy(`${field}:include_unknown`)).toBe(false);
    });

    it.each([
      ['works', 'has_abstract'],
      ['works', 'has_content.pdf'],
      ['works', 'mag_only'],
      ['works', 'open_access.any_repository_has_fulltext:include_unknown'],
      ['sources', 'is_in_doaj'],
      ['works', 'has_ai_disclosure'],
      ['awards', 'has_proposal'],
    ] as const)(
      'sends no cursor for %s boolean %s under order "key" (gh #123)',
      async (entityType, groupBy) => {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
        );
        const service = await getService();
        await service.analyze({ entityType, groupBy, order: 'key' }, createMockContext());
        expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
      },
    );

    /**
     * Every field OpenAlex answers with all of its buckets on one count-descending page whatever
     * `cursor` or `per_page` says: each was sent `cursor=*` with a `per_page` below its bucket
     * count and came back whole, in count order, with `next_cursor: null` (live, 2026-12-14). No
     * parameter gives them key order, so no cursor is sent. (gh #164)
     */
    const FIXED_BUCKET_FIELDS_LIVE = [
      ['works', 'version'],
      ['works', 'best_open_version'],
      ['works', 'authorships.institutions.continent'],
      ['works', 'institutions.continent'],
      ['authors', 'last_known_institutions.continent'],
      ['sources', 'continent'],
      ['institutions', 'continent'],
      ['publishers', 'continent'],
      ['funders', 'continent'],
      ['awards', 'institution_awarded.continent'],
      ['awards', 'recipient_countries.continent'],
    ] as const;

    it.each(FIXED_BUCKET_FIELDS_LIVE)(
      'sends no cursor for %s fixed-bucket %s under order "key" or a caller cursor (gh #164)',
      async (entityType, field) => {
        vi.mocked(globalThis.fetch).mockImplementation(async () =>
          Response.json({ meta: { count: 0 }, group_by: [] }),
        );
        const service = await getService();
        // `:known` is OpenAlex's deprecated spelling of a field with no unknown bucket.
        for (const groupBy of [field, `${field}:include_unknown`, `${field}:known`]) {
          for (const ask of [
            { order: 'key' },
            { cursor: 'IjE0MDAi' },
            { order: 'count', cursor: 'IjE0MDAi' },
            { order: 'key', cursor: '*' },
          ] as const) {
            await service.analyze({ entityType, groupBy, ...ask }, createMockContext());
            const { searchParams } = lastFetchUrl();
            expect(searchParams.get('group_by')).toBe(groupBy);
            expect(searchParams.has('cursor'), `${groupBy} ${JSON.stringify(ask)}`).toBe(false);
            expect(searchParams.has('sort')).toBe(false);
          }
        }
      },
    );

    it.each([
      'primary_location.version',
      'best_oa_location.version',
      'locations.version',
      'primary_topic.domain.id',
      'publication_year',
      'repository',
      'journal',
      'sustainable_development_goals.id',
    ])('still walks %s by cursor, bare and with :include_unknown (gh #164)', async (field) => {
      vi.mocked(globalThis.fetch).mockImplementation(async () =>
        Response.json({ meta: { count: 0 }, group_by: [] }),
      );
      const service = await getService();
      for (const groupBy of [field, `${field}:include_unknown`]) {
        for (const [ask, sent] of [
          [{ order: 'key' }, '*'],
          [{ cursor: 'IjE0MDAi' }, 'IjE0MDAi'],
        ] as const) {
          await service.analyze({ entityType: 'works', groupBy, ...ask }, createMockContext());
          expect(lastFetchUrl().searchParams.get('cursor')).toBe(sent);
        }
      }
    });

    it.each(['oa_status', 'apc_paid.value_usd', 'authorships.institutions.country_code'])(
      'still sends cursor=* for non-boolean %s under order "key" (gh #123)',
      async (groupBy) => {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ meta: { count: 0 }, group_by: [] }), { status: 200 }),
        );
        const service = await getService();
        await service.analyze({ entityType: 'works', groupBy, order: 'key' }, createMockContext());
        expect(lastFetchUrl().searchParams.get('cursor')).toBe('*');
      },
    );
  });

  // --- Multi-field group_by (gh #150) ---

  /**
   * OpenAlex nests up to three comma-separated group_by fields: each group carries the next
   * level's `groups`, `per_page` applies at every level, `:include_unknown` is per field, and a
   * multi-field request refuses `cursor` but honors `sort=key:asc` at every level. Fixtures are
   * trimmed from live responses (2026-12-05); a group whose nested field is empty for every
   * entity carries `groups: []`.
   */
  describe('multi-field group_by (gh #150)', () => {
    type Node = { key: string; key_display_name: string | null; count: number; groups?: Node[] };

    function respond(groups: Node[], path = '/works') {
      routeFetch({
        [path]: () =>
          jsonResponse({ meta: { count: 2808, groups_count: groups.length }, group_by: groups }),
      });
    }

    /** Every group in the result tree as `depth:key:flag`, depth-first. */
    function flatten(groups: GroupTree[], depth = 1): string[] {
      return groups.flatMap((g) => [
        `${depth}:${g.key}:${g.is_unknown === true ? 'unknown' : '-'}`,
        ...flatten(g.groups ?? [], depth + 1),
      ]);
    }
    type GroupTree = { key: string; is_unknown?: true; groups?: GroupTree[] };

    it('keeps the nested level of a two-field group_by, labels normalized, deepest level bare', async () => {
      respond([
        {
          key: '2022',
          key_display_name: '2022',
          count: 1413,
          groups: [
            {
              key: 'https://openalex.org/types/article',
              key_display_name: 'article',
              count: 1029,
            },
            {
              key: 'https://openalex.org/types/book-chapter',
              key_display_name: 'book &amp; <i>chapter</i>',
              count: 142,
            },
          ],
        },
        { key: '1801', key_display_name: '1801', count: 7, groups: [] },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year,type', perPage: 3 },
        createMockContext(),
      );

      expect(lastFetchUrl().searchParams.get('group_by')).toBe('publication_year,type');
      expect(result.groups).toEqual([
        {
          key: '2022',
          key_display_name: '2022',
          count: 1413,
          groups: [
            {
              key: 'https://openalex.org/types/article',
              key_display_name: 'article',
              count: 1029,
            },
            {
              key: 'https://openalex.org/types/book-chapter',
              key_display_name: 'book & chapter',
              count: 142,
            },
          ],
        },
        { key: '1801', key_display_name: '1801', count: 7, groups: [] },
      ]);
      expect(result.groups[0]?.groups?.[0]).not.toHaveProperty('groups');
      expect(result.meta).toEqual({ count: 2808, groups_count: 2, next_cursor: null });
    });

    it('nests a three-field group_by to the third level, which carries no groups key', async () => {
      respond([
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
                { key: 'gold', key_display_name: 'gold', count: 400 },
                { key: 'closed', key_display_name: 'closed', count: 300 },
              ],
            },
          ],
        },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year,type,oa_status' },
        createMockContext(),
      );

      const third = result.groups[0]?.groups?.[0]?.groups;
      expect(third).toEqual([
        { key: 'gold', key_display_name: 'gold', count: 400 },
        { key: 'closed', key_display_name: 'closed', count: 300 },
      ]);
      for (const group of third ?? []) expect(group).not.toHaveProperty('groups');
    });

    it('leaves a single-field group without a groups key (gh #150 regression)', async () => {
      respond([{ key: '2024', key_display_name: '2024', count: 50 }]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year' },
        createMockContext(),
      );
      expect(result.groups).toEqual([{ key: '2024', key_display_name: '2024', count: 50 }]);
      expect(result.groups[0]).not.toHaveProperty('groups');
    });

    /**
     * Each level carries its own unknown flag: `include_unknown` suffixes every field, and a
     * native suffix enables only the field it is written on. The fixture holds an unknown bucket
     * at all three levels, in each of the key shapes OpenAlex uses there.
     */
    const UNKNOWN_TREE: Node[] = [
      {
        key: 'https://openalex.org/languages/unknown',
        key_display_name: 'unknown',
        count: 9,
        groups: [
          {
            key: '-111',
            key_display_name: '-111',
            count: 6,
            groups: [
              {
                key: 'https://openalex.org/countries/UNKNOWN',
                key_display_name: 'unknown',
                count: 4,
              },
              {
                key: 'https://openalex.org/countries/US',
                key_display_name: 'United States',
                count: 2,
              },
            ],
          },
          {
            key: '2024',
            key_display_name: '2024',
            count: 3,
            groups: [
              {
                key: 'https://openalex.org/countries/UNKNOWN',
                key_display_name: 'unknown',
                count: 3,
              },
            ],
          },
        ],
      },
      {
        key: 'https://openalex.org/languages/en',
        key_display_name: 'English',
        count: 5,
        groups: [
          {
            key: '2024',
            key_display_name: '2024',
            count: 5,
            groups: [
              {
                key: 'https://openalex.org/countries/US',
                key_display_name: 'United States',
                count: 5,
              },
            ],
          },
        ],
      },
    ];
    const FIELDS = ['language', 'publication_year', 'authorships.institutions.country_code'];

    it.each([
      [
        'include_unknown on every field',
        FIELDS.join(','),
        true,
        FIELDS.map((f) => `${f}:include_unknown`).join(','),
        [true, true, true],
      ],
      [
        'a native suffix on the first field alone',
        `${FIELDS[0]}:include_unknown,${FIELDS[1]},${FIELDS[2]}`,
        false,
        `${FIELDS[0]}:include_unknown,${FIELDS[1]},${FIELDS[2]}`,
        [true, false, false],
      ],
      [
        'a native suffix on the middle field alone',
        `${FIELDS[0]},${FIELDS[1]}:include_unknown,${FIELDS[2]}`,
        false,
        `${FIELDS[0]},${FIELDS[1]}:include_unknown,${FIELDS[2]}`,
        [false, true, false],
      ],
      [
        'a native suffix on the last field alone',
        `${FIELDS.join(',')}:include_unknown`,
        false,
        `${FIELDS.join(',')}:include_unknown`,
        [false, false, true],
      ],
      [
        'a native suffix beside include_unknown, added once per field',
        `${FIELDS[0]}:include_unknown,${FIELDS[1]},${FIELDS[2]}`,
        true,
        FIELDS.map((f) => `${f}:include_unknown`).join(','),
        [true, true, true],
      ],
      ['include_unknown off', FIELDS.join(','), false, FIELDS.join(','), [false, false, false]],
    ] as const)(
      'flags the unknown bucket per level with %s',
      async (_label, groupBy, includeUnknown, sent, [top, middle, deepest]) => {
        respond(UNKNOWN_TREE);
        const service = await getService();
        const result = await service.analyze(
          { entityType: 'works', groupBy, includeUnknown },
          createMockContext(),
        );

        expect(lastFetchUrl().searchParams.get('group_by')).toBe(sent);
        const flag = (on: boolean) => (on ? 'unknown' : '-');
        expect(flatten(result.groups)).toEqual([
          `1:https://openalex.org/languages/unknown:${flag(top)}`,
          `2:-111:${flag(middle)}`,
          `3:https://openalex.org/countries/UNKNOWN:${flag(deepest)}`,
          '3:https://openalex.org/countries/US:-',
          '2:2024:-',
          `3:https://openalex.org/countries/UNKNOWN:${flag(deepest)}`,
          '1:https://openalex.org/languages/en:-',
          '2:2024:-',
          '3:https://openalex.org/countries/US:-',
        ]);
      },
    );

    /**
     * One decision sets `sort` and `cursor`: a single non-boolean field walks key order with
     * `cursor=*`; several fields under order "key" send `sort=key:asc`, which OpenAlex applies at
     * every level, and never `cursor=*`, which it refuses for a multi-field group_by. A caller's
     * own cursor is forwarded as-is.
     */
    it.each([
      ['publication_year', 'key', undefined, null, '*'],
      ['publication_year', undefined, undefined, null, null],
      ['publication_year', 'count', undefined, null, null],
      ['is_oa', 'key', undefined, null, null],
      ['publication_year', undefined, 'IjE0MDAi', null, 'IjE0MDAi'],
      ['type,oa_status', 'key', undefined, 'key:asc', null],
      ['type,oa_status', 'count', undefined, null, null],
      ['type,oa_status', undefined, undefined, null, null],
      ['publication_year,type,oa_status', 'key', undefined, 'key:asc', null],
      ['type,oa_status:include_unknown', 'key', undefined, 'key:asc', null],
      ['type,is_oa', 'key', undefined, 'key:asc', null],
      ['is_oa,type', 'key', undefined, 'key:asc', null],
      ['type,oa_status', undefined, 'IjE0MDAi', null, 'IjE0MDAi'],
      // OpenAlex refuses both of these with HTTP 400, and that refusal is the caller's answer.
      ['is_oa', undefined, 'IjE0MDAi', null, 'IjE0MDAi'],
      ['version,type', undefined, 'IjE0MDAi', null, 'IjE0MDAi'],
      ['type,version', 'key', undefined, 'key:asc', null],
    ] as const)(
      'group_by %s with order %s and cursor %s sends sort %s and cursor %s',
      async (groupBy, order, cursor, sort, sentCursor) => {
        respond([]);
        const service = await getService();
        await service.analyze({ entityType: 'works', groupBy, order, cursor }, createMockContext());
        expect(lastFetchUrl().searchParams.get('sort')).toBe(sort);
        expect(lastFetchUrl().searchParams.get('cursor')).toBe(sentCursor);
      },
    );

    it.each([
      [
        'a boolean field',
        'is_oa,type',
        "Field 'is_oa' is not supported in a multi-dimensional group_by. Combine plain group-able fields instead.",
      ],
      [
        'a fourth field',
        'publication_year,type,oa_status,language',
        'group_by supports at most 3 dimensions; got 4.',
      ],
      [
        'a domain field',
        'primary_topic.domain.id,type',
        "Field 'primary_topic.domain.id' is not supported in a multi-dimensional group_by. Combine plain group-able fields instead.",
      ],
    ] as const)(
      'passes OpenAlex refusal of %s through as InvalidParams, sending no cursor',
      async (_label, groupBy, message) => {
        routeFetch({
          '/works': () => jsonResponse({ error: 'Invalid query parameters error.', message }, 400),
        });
        const service = await getService();
        const error = await service
          .analyze({ entityType: 'works', groupBy, order: 'key' }, createMockContext())
          .then(
            () => {
              throw new Error('expected analyze to reject');
            },
            (e: unknown) => e as { code: number; message: string; data: { reason?: unknown } },
          );
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data.reason).toBe('upstream_invalid_params_other');
        expect(error.message).toContain(message);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(lastFetchUrl().searchParams.get('group_by')).toBe(groupBy);
        expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
      },
    );
  });

  // --- Ranked aggregation (gh #151) ---

  /**
   * `rankBy` is sent as `sort=<field>.<stat>:desc`; OpenAlex returns the statistic as a sibling
   * of `count` keyed `<stat>_<field>` (dots as underscores) on every group at every level, and the
   * normalizer lifts that one key into `metric`. Fixtures are trimmed from live responses
   * (2026-12-05).
   */
  describe('rank_by (gh #151)', () => {
    type Node = {
      key: string;
      key_display_name: string | null;
      count: number;
      groups?: Node[];
      [statistic: string]: unknown;
    };

    function respond(groups: Node[], path = '/works') {
      routeFetch({
        [path]: () =>
          jsonResponse({ meta: { count: 6843, groups_count: groups.length }, group_by: groups }),
      });
    }

    it('without rankBy, drops the statistic keys upstream sends beside count, at every level', async () => {
      respond([
        {
          key: '2022',
          key_display_name: '2022',
          count: 1413,
          sum_cited_by_count: 14470.0,
          groups: [
            {
              key: 'https://openalex.org/types/article',
              key_display_name: 'article',
              count: 1029,
              sum_cited_by_count: 13401.0,
            },
          ],
        },
      ]);
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year,type' },
        createMockContext(),
      );

      expect(lastFetchUrl().searchParams.has('sort')).toBe(false);
      expect(result.groups).toEqual([
        {
          key: '2022',
          key_display_name: '2022',
          count: 1413,
          groups: [
            { key: 'https://openalex.org/types/article', key_display_name: 'article', count: 1029 },
          ],
        },
      ]);
    });

    /** Every group in the result tree as `depth:key:metric name=value`, depth-first. */
    type MetricTree = {
      key: string;
      metric?: { name: string; value: number | string | null };
      groups?: MetricTree[];
    };
    function flattenMetrics(groups: MetricTree[], depth = 1): string[] {
      return groups.flatMap((g) => [
        `${depth}:${g.key}:${g.metric ? `${g.metric.name}=${g.metric.value}` : '-'}`,
        ...flattenMetrics(g.groups ?? [], depth + 1),
      ]);
    }

    /**
     * A three-field tree carrying `<stat>_cited_by_count` at every level, null on one group at
     * each nested level, beside a statistic of another field the request did not name.
     */
    function rankedTree(stat: string): Node[] {
      const metric = `${stat}_cited_by_count`;
      return [
        {
          key: '2022',
          key_display_name: '2022',
          count: 1413,
          [metric]: 14470.0,
          mean_fwci: 1.2,
          groups: [
            {
              key: 'https://openalex.org/types/article',
              key_display_name: 'article',
              count: 1029,
              [metric]: 13401.5,
              groups: [
                { key: 'gold', key_display_name: 'gold', count: 229, [metric]: 5865.0 },
                { key: 'closed', key_display_name: 'closed', count: 315, [metric]: null },
              ],
            },
            {
              key: 'https://openalex.org/types/book-chapter',
              key_display_name: 'book-chapter',
              count: 142,
              [metric]: null,
              groups: [{ key: 'closed', key_display_name: 'closed', count: 136, [metric]: 0.0 }],
            },
          ],
        },
      ];
    }

    it.each(['sum', 'mean', 'min', 'max'] as const)(
      'sends sort=cited_by_count.%s:desc and lifts that statistic into metric at every level',
      async (stat) => {
        respond(rankedTree(stat));
        const service = await getService();
        const result = await service.analyze(
          {
            entityType: 'works',
            groupBy: 'publication_year,type,oa_status',
            rankBy: { field: 'cited_by_count', stat },
          },
          createMockContext(),
        );

        expect(lastFetchUrl().searchParams.get('sort')).toBe(`cited_by_count.${stat}:desc`);
        expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
        const name = `${stat}_cited_by_count`;
        expect(flattenMetrics(result.groups)).toEqual([
          `1:2022:${name}=14470`,
          `2:https://openalex.org/types/article:${name}=13401.5`,
          `3:gold:${name}=5865`,
          `3:closed:${name}=null`,
          `2:https://openalex.org/types/book-chapter:${name}=null`,
          `3:closed:${name}=0`,
        ]);
        // The raw upstream key is lifted, not copied; a statistic the request did not name is dropped.
        expect(JSON.stringify(result.groups)).not.toContain(`"${name}":`);
        expect(JSON.stringify(result.groups)).not.toContain('mean_fwci');
        expect(result.groups[0]?.groups?.[0]?.groups?.[0]).not.toHaveProperty('groups');
      },
    );

    /**
     * OpenAlex keys the statistic `<stat>_<field>` with every dot of the field an underscore, on
     * every entity type, and ranks a true/false field too (live, 2026-12-05).
     */
    it.each([
      [
        'authors',
        'last_known_institutions.id',
        { field: 'summary_stats.h_index', stat: 'max' },
        'summary_stats.h_index.max:desc',
        { name: 'max_summary_stats_h_index', value: null },
      ],
      [
        'awards',
        'funder.id',
        { field: 'amount_usd', stat: 'sum' },
        'amount_usd.sum:desc',
        { name: 'sum_amount_usd', value: 230144317705.94 },
      ],
      [
        'works',
        'apc_paid.value_usd',
        { field: 'apc_paid.value_usd', stat: 'mean' },
        'apc_paid.value_usd.mean:desc',
        { name: 'mean_apc_paid_value_usd', value: null },
      ],
      [
        'works',
        'is_oa',
        { field: 'cited_by_count', stat: 'sum' },
        'cited_by_count.sum:desc',
        { name: 'sum_cited_by_count', value: 40560 },
      ],
    ] as const)(
      'ranks %s by %s with %j: sends %s and lifts %j',
      async (entityType, groupBy, rankBy, sort, metric) => {
        respond(
          [
            {
              key: 'https://openalex.org/X1',
              key_display_name: 'X',
              count: 7,
              [metric.name]: metric.value,
            },
          ],
          `/${entityType}`,
        );
        const service = await getService();
        const result = await service.analyze(
          { entityType, groupBy, rankBy, order: undefined },
          createMockContext(),
        );

        expect(lastFetchUrl().pathname).toBe(`/${entityType}`);
        expect(lastFetchUrl().searchParams.get('group_by')).toBe(groupBy);
        expect(lastFetchUrl().searchParams.get('sort')).toBe(sort);
        expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
        expect(result.groups).toEqual([
          { key: 'https://openalex.org/X1', key_display_name: 'X', count: 7, metric },
        ]);
      },
    );

    it('lifts the metric onto the unknown bucket and onto a group whose nested list is empty', async () => {
      respond([
        {
          key: 'https://openalex.org/languages/unknown',
          key_display_name: 'unknown',
          count: 1,
          sum_cited_by_count: 0.0,
          groups: [],
        },
      ]);
      const service = await getService();
      const result = await service.analyze(
        {
          entityType: 'works',
          groupBy: 'language,type',
          includeUnknown: true,
          rankBy: { field: 'cited_by_count', stat: 'sum' },
        },
        createMockContext(),
      );

      expect(result.groups).toEqual([
        {
          key: 'https://openalex.org/languages/unknown',
          key_display_name: 'unknown',
          count: 1,
          is_unknown: true,
          metric: { name: 'sum_cited_by_count', value: 0 },
          groups: [],
        },
      ]);
    });

    /**
     * A ranking decides the request alone, whatever `order` or `cursor` say — the tool rejects
     * those pairs first — and an empty ranked page is an honest empty result.
     */
    it.each([
      ['publication_year', undefined, undefined],
      ['publication_year,type', 'key', undefined],
      ['publication_year', 'key', 'IjE0MDAi'],
    ] as const)(
      'sends only the ranking sort for group_by %s with order %s and cursor %s',
      async (groupBy, order, cursor) => {
        respond([]);
        const service = await getService();
        const result = await service.analyze(
          { entityType: 'works', groupBy, order, cursor, rankBy: { field: 'fwci', stat: 'mean' } },
          createMockContext(),
        );

        expect(lastFetchUrl().searchParams.get('sort')).toBe('fwci.mean:desc');
        expect(lastFetchUrl().searchParams.has('cursor')).toBe(false);
        expect(result.groups).toEqual([]);
      },
    );

    /**
     * OpenAlex accepts a ranking sort on a continent group_by, or works `version` or
     * `best_open_version`, and ignores it: it serves the plain count-order groups with the
     * statistic on none of them (live, 2026-12-05; a multi-field group_by refuses those fields).
     * The groups come back without `metric`, for the tool to disclose.
     */
    it('returns the groups without a metric when OpenAlex sends the statistic on none of them', async () => {
      respond(
        [
          { key: 'unknown', key_display_name: 'unknown', count: 45446770 },
          { key: 'Q48', key_display_name: 'Asia', count: 23589194 },
        ],
        '/authors',
      );
      const service = await getService();
      const result = await service.analyze(
        {
          entityType: 'authors',
          groupBy: 'last_known_institutions.continent',
          rankBy: { field: 'works_count', stat: 'sum' },
        },
        createMockContext(),
      );

      expect(lastFetchUrl().searchParams.get('sort')).toBe('works_count.sum:desc');
      expect(result.groups).toEqual([
        { key: 'unknown', key_display_name: 'unknown', count: 45446770 },
        { key: 'Q48', key_display_name: 'Asia', count: 23589194 },
      ]);
    });

    it.each([
      ['absent from a nested group', undefined],
      ['a string', '2090.0'],
    ] as const)(
      'fails a ranked page whose statistic is %s rather than reporting no metric',
      async (_label, nestedValue) => {
        respond([
          {
            key: '2022',
            key_display_name: '2022',
            count: 3,
            sum_cited_by_count: 9.0,
            groups: [
              {
                key: 'https://openalex.org/types/article',
                key_display_name: 'article',
                count: 3,
                ...(nestedValue === undefined ? {} : { sum_cited_by_count: nestedValue }),
              },
            ],
          },
        ]);
        const service = await getService();

        await expect(
          service.analyze(
            {
              entityType: 'works',
              groupBy: 'publication_year,type',
              rankBy: { field: 'cited_by_count', stat: 'sum' },
            },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining(
            'no sum_cited_by_count value for the group https://openalex.org/types/article',
          ),
          data: { reason: 'upstream_unavailable' },
        });
      },
    );
  });

  /**
   * OpenAlex reads a group_by segment byte for byte: `publication_year, type` fails with HTTP 400
   * " type is not a valid field" (2026-12-05). Each segment is trimmed before it is sent, its
   * native suffix read after the trim.
   */
  describe('group_by whitespace around a comma', () => {
    it.each([
      ['publication_year, type', false, 'publication_year,type', false],
      [
        ' publication_year ,  type:include_unknown ',
        false,
        'publication_year,type:include_unknown',
        true,
      ],
      [
        'publication_year,\ttype',
        true,
        'publication_year:include_unknown,type:include_unknown',
        true,
      ],
    ] as const)(
      'sends group_by %j (include_unknown %s) as %j',
      async (groupBy, includeUnknown, sent, flagsNested) => {
        routeFetch({
          '/works': () =>
            jsonResponse({
              meta: { count: 3, groups_count: 1 },
              group_by: [
                {
                  key: '2024',
                  key_display_name: '2024',
                  count: 3,
                  groups: [
                    {
                      key: 'https://openalex.org/types/unknown',
                      key_display_name: 'unknown',
                      count: 3,
                    },
                  ],
                },
              ],
            }),
        });
        const service = await getService();
        const result = await service.analyze(
          { entityType: 'works', groupBy, includeUnknown },
          createMockContext(),
        );

        expect(lastFetchUrl().searchParams.get('group_by')).toBe(sent);
        expect(result.groups[0]?.groups?.[0]?.is_unknown).toBe(flagsNested ? true : undefined);
      },
    );
  });

  // --- Response metrics ---

  /**
   * One `OpenAlex response metrics` record per billed (2xx) response, at `info`, through the
   * framework's module `logger` — never `ctx.log`, which would also send it to the client. It is
   * written once the response is billed, parsed or not, so a call's records sum to the `budget`
   * it returns. It names the endpoint by route and the request by parameter names only. (gh #140)
   */
  describe('response metrics logging (gh #140)', () => {
    /** Every message `ctx.log` received, at any level. */
    function ctxLogMessages(ctx: Context): () => unknown[] {
      const spies = (['debug', 'info', 'notice', 'warning', 'error'] as const).map((level) =>
        vi.spyOn(ctx.log, level),
      );
      return () => spies.flatMap((spy) => spy.mock.calls.map(([msg]) => msg));
    }

    /** A 200 carrying the budget headers, with a body every request shape reads. */
    function billed(cost: number, body: unknown = { meta: { count: 0 }, results: [] }) {
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: budgetHeaders({ cost, remaining: 0.5, reset: 3600 }),
      });
    }

    it('writes header budget figures, db latency, route, and param names through the module logger', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            meta: { count: 10, per_page: 25, cost_usd: 0.0002, db_response_time_ms: 42 },
            results: [],
          }),
          { status: 200, headers: budgetHeaders({ cost: 0.0002, remaining: 0.0688, reset: 5554 }) },
        ),
      );
      const { contexts, records } = await spyMetricsRecords();
      const service = await getService();
      const ctx = createMockContext();
      const ctxMessages = ctxLogMessages(ctx);

      await service.search(
        { entityType: 'works', query: 'machine learning', filters: { publication_year: '2020' } },
        ctx,
      );

      expect(records()).toEqual([
        {
          route: '/works',
          params: ['search', 'filter', 'select', 'per_page', 'cursor'],
          costUsd: 0.0002,
          budgetRemainingUsd: 0.0688,
          budgetResetsInSeconds: 5554,
          dbResponseTimeMs: 42,
        },
      ]);
      // The fields the service adds; the logger projects the rest of the context to its
      // canonical correlation fields (requestId, traceId, tenantId, …).
      const written = JSON.stringify(records());
      expect(contexts()[0]?.requestId).toBe(ctx.requestId);
      expect(written).not.toContain('machine learning');
      expect(written).not.toContain('2020');
      expect(ctxMessages()).not.toContain('OpenAlex response metrics');
    });

    it('logs db latency alone when the response carries no budget headers', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({ meta: { count: 10, db_response_time_ms: 42 }, results: [] }),
          { status: 200 },
        ),
      );
      const { records } = await spyMetricsRecords();
      const service = await getService();

      await service.search({ entityType: 'works' }, createMockContext());

      expect(records()).toHaveLength(1);
      expect(records()[0]).toMatchObject({ dbResponseTimeMs: 42 });
      expect(records()[0]).not.toHaveProperty('costUsd');
    });

    it('does not log metrics when neither headers nor meta carry them', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 0 }, results: [] }), { status: 200 }),
      );
      const { records } = await spyMetricsRecords();
      const service = await getService();
      const ctx = createMockContext();
      const ctxMessages = ctxLogMessages(ctx);

      await service.search({ entityType: 'works' }, ctx);

      expect(records()).toEqual([]);
      expect(ctxMessages()).not.toContain('OpenAlex response metrics');
    });

    type Call = (service: Awaited<ReturnType<typeof getService>>, ctx: Context) => Promise<unknown>;
    it.each<[string, Call, string, string, string]>([
      [
        'a DOI lookup',
        (service, ctx) => service.search({ entityType: 'works', id: '10.1038/nature12373' }, ctx),
        '/works/doi:10.1038/nature12373',
        '/works/{id}',
        'nature12373',
      ],
      [
        'a keyword slug lookup',
        (service, ctx) => service.search({ entityType: 'keywords', id: 'groundwater' }, ctx),
        '/keywords/groundwater',
        '/keywords/{id}',
        'groundwater',
      ],
      [
        'a works list',
        (service, ctx) => service.search({ entityType: 'works', query: 'karst aquifers' }, ctx),
        '/works',
        '/works',
        'karst aquifers',
      ],
      [
        'a typed autocomplete',
        (service, ctx) => service.autocomplete({ entityType: 'works', query: 'Hinton' }, ctx),
        '/autocomplete/works',
        '/autocomplete/works',
        'Hinton',
      ],
      [
        'a cross-entity autocomplete',
        (service, ctx) => service.autocomplete({ query: 'Hinton' }, ctx),
        '/autocomplete',
        '/autocomplete',
        'Hinton',
      ],
    ])(
      'names %s by route, with no caller text on the record',
      async (_label, call, path, route, callerText) => {
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(
            billed(0, {
              id: 'https://openalex.org/W1',
              display_name: 'Record',
              meta: { count: 0 },
              results: [],
            }),
          ),
        );
        const { records } = await spyMetricsRecords();
        const service = await getService();

        await call(service, createMockContext());

        expect(lastFetchUrl().pathname).toBe(path);
        expect(records()).toHaveLength(1);
        expect(records()[0]?.route).toBe(route);
        expect(JSON.stringify(records())).not.toContain(callerText);
      },
    );

    it("carries the tool call's requestId and toolName on the record", async () => {
      vi.mocked(globalThis.fetch).mockImplementation(() => Promise.resolve(billed(0.0001)));
      const { contexts } = await spyMetricsRecords();
      const service = await getService();
      const ctx: Context = {
        ...createMockContext({ requestId: 'req-140' }),
        extra: { toolName: 'openalex_search_entities' },
      };

      await service.search({ entityType: 'works' }, ctx);

      expect(contexts()).toHaveLength(1);
      expect(contexts()[0]).toMatchObject({
        requestId: 'req-140',
        extra: { toolName: 'openalex_search_entities', route: '/works', costUsd: 0.0001 },
      });
    });

    it('sums to the returned budget across the two requests a sampled search issues', async () => {
      const responses = [billed(0.001), billed(0.0005)];
      vi.mocked(globalThis.fetch).mockImplementation(() => {
        const response = responses.shift();
        return response ? Promise.resolve(response) : Promise.reject(new Error('extra fetch'));
      });
      const { records } = await spyMetricsRecords();
      const service = await getService();
      const ctx = createMockContext();

      await service.search({ entityType: 'works', sample: 5 }, ctx);

      const logged = records().map((record) => record.costUsd as number);
      expect(logged.sort()).toEqual([0.0005, 0.001]);
      expect(getEnrichment(ctx).budget).toMatchObject({
        costUsd: logged.reduce((sum, cost) => sum + cost, 0),
      });
    });

    it('logs the billed attempt whose truncated body was retried, so the records sum to the returned cost', async () => {
      vi.useFakeTimers();
      const responses = [
        new Response('{"meta": {"count": 5, "per_p', {
          status: 200,
          headers: budgetHeaders({ cost: 0.001, remaining: 0.069, reset: 5560 }),
        }),
        new Response(
          JSON.stringify({ meta: { count: 5, per_page: 5, db_response_time_ms: 7 }, results: [] }),
          { status: 200, headers: budgetHeaders({ cost: 0.001, remaining: 0.068, reset: 5558 }) },
        ),
      ];
      vi.mocked(globalThis.fetch).mockImplementation(() => {
        const response = responses.shift();
        return response ? Promise.resolve(response) : Promise.reject(new Error('extra fetch'));
      });
      const { records } = await spyMetricsRecords();
      const service = await getService();
      const ctx = createMockContext();

      const pending = service.search({ entityType: 'works' }, ctx);
      await vi.runAllTimersAsync();
      await pending;

      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(records()).toEqual([
        expect.not.objectContaining({ dbResponseTimeMs: expect.anything() }),
        expect.objectContaining({ dbResponseTimeMs: 7 }),
      ]);
      expect(records().map((record) => record.costUsd)).toEqual([0.001, 0.001]);
      expect(getEnrichment(ctx).budget).toMatchObject({ costUsd: 0.002 });
    });

    it.each<[string, (() => Promise<Response>)[], number]>([
      ['a 400', [() => Promise.resolve(jsonResponse({ message: 'Invalid cursor.' }, 400))], 0],
      [
        'a 503 on every attempt',
        Array.from({ length: 3 }, () => () => Promise.resolve(new Response('', { status: 503 }))),
        0,
      ],
      [
        'a 503, then a billed 200',
        [
          () => Promise.resolve(new Response('', { status: 503 })),
          () => Promise.resolve(billed(0.0001)),
        ],
        1,
      ],
      [
        'a network failure, then a billed 200',
        [
          () => Promise.reject(new TypeError('fetch failed')),
          () => Promise.resolve(billed(0.0001)),
        ],
        1,
      ],
    ])('writes a record only for the 2xx response after %s', async (_label, answers, expected) => {
      vi.useFakeTimers();
      vi.mocked(globalThis.fetch).mockImplementation(() => {
        const answer = answers.shift();
        return answer ? answer() : Promise.reject(new Error('extra fetch'));
      });
      const { records } = await spyMetricsRecords();
      const service = await getService();
      const ctx = createMockContext();
      const ctxMessages = ctxLogMessages(ctx);

      const pending = service.search({ entityType: 'works' }, ctx).catch(() => undefined);
      await vi.runAllTimersAsync();
      await pending;

      expect(records()).toHaveLength(expected);
      for (const record of records()) expect(record.costUsd).toBe(0.0001);
      expect(answers).toHaveLength(0);
      expect(ctxMessages()).not.toContain('OpenAlex response metrics');
    });
  });

  /**
   * The one parse of a request path: the entity type field suggestions rank against, and the
   * route a metrics record names. Every shape the service builds. (gh #139, #140)
   */
  describe('parseRequestPath (gh #139, #140)', () => {
    it.each([
      ['/works', 'works', '/works'],
      ['/authors', 'authors', '/authors'],
      ['/funders', 'funders', '/funders'],
      ['/works/W2741809807', 'works', '/works/{id}'],
      ['/works/doi:10.1038/nature12373', 'works', '/works/{id}'],
      ['/works/W2741809807%23x', 'works', '/works/{id}'],
      ['/works/W2741809807/references', 'works', '/works/{id}/references'],
      ['/works/doi:10.1000/references', 'works', '/works/{id}'],
      ['/keywords/groundwater', 'keywords', '/keywords/{id}'],
      ['/autocomplete', undefined, '/autocomplete'],
      ['/references/check', undefined, '/references/check'],
    ] as const)('%s reads entity type %s and route %s', async (path, entityType, route) => {
      const { parseRequestPath } = await import('@/services/openalex/request-errors.js');
      expect(parseRequestPath(path)).toEqual({ entityType, route });
    });

    it('reads /autocomplete/<type> as <type> for every autocomplete entity type', async () => {
      const { parseRequestPath } = await import('@/services/openalex/request-errors.js');
      const { AUTOCOMPLETE_ENTITY_TYPES } = await import('@/services/openalex/types.js');
      expect(AUTOCOMPLETE_ENTITY_TYPES).toHaveLength(8);
      for (const entityType of AUTOCOMPLETE_ENTITY_TYPES) {
        expect(parseRequestPath(`/autocomplete/${entityType}`)).toEqual({
          entityType,
          route: `/autocomplete/${entityType}`,
        });
      }
    });
  });

  // --- Budget enrichment ---

  describe('budget enrichment', () => {
    it('enriches budget from the rate-limit headers on a list search', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 4260025, per_page: 5 }, results: [] }), {
          status: 200,
          headers: budgetHeaders({ cost: 0.001, remaining: 0.0689, reset: 5554 }),
        }),
      );
      const service = await getService();
      const ctx = createMockContext();

      await service.search({ entityType: 'works', query: 'machine learning' }, ctx);

      expect(getEnrichment(ctx).budget).toEqual({
        costUsd: 0.001,
        remainingUsd: 0.0689,
        resetsInSeconds: 5554,
      });
    });

    it('enriches budget on a singleton id lookup, whose body carries no meta wrapper', async () => {
      // The regression this whole mechanism exists for: `/works/{id}` returns a bare entity
      // record — no `meta`, so `meta.cost_usd` is unavailable. Headers are the only channel,
      // and `costUsd: 0` is the signal that ID lookups are free.
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({ id: 'https://openalex.org/W2741809807', display_name: 'A' }),
          {
            status: 200,
            headers: budgetHeaders({ cost: 0, remaining: 0.0699, reset: 5557 }),
          },
        ),
      );
      const service = await getService();
      const ctx = createMockContext();

      const result = await service.search({ entityType: 'works', id: 'W2741809807' }, ctx);

      expect(result.results).toHaveLength(1);
      expect(getEnrichment(ctx).budget).toEqual({
        costUsd: 0,
        remainingUsd: 0.0699,
        resetsInSeconds: 5557,
      });
    });

    it('sums cost across the two requests a sampled search issues', async () => {
      // Sampling pairs the sample request with a population-count request; both are billed,
      // so the caller-visible cost has to be the sum, not the last response's line item.
      const responses = [
        new Response(JSON.stringify({ meta: { count: 5, per_page: 5 }, results: [] }), {
          status: 200,
          headers: budgetHeaders({ cost: 0.001, remaining: 0.069, reset: 5560 }),
        }),
        new Response(JSON.stringify({ meta: { count: 900, per_page: 1 }, results: [] }), {
          status: 200,
          headers: budgetHeaders({ cost: 0.0005, remaining: 0.0685, reset: 5558 }),
        }),
      ];
      let call = 0;
      vi.mocked(globalThis.fetch).mockImplementation(() => {
        const response = responses[call++];
        if (!response) throw new Error('unexpected extra fetch');
        return Promise.resolve(response);
      });
      const service = await getService();
      const ctx = createMockContext();

      await service.search({ entityType: 'works', sample: 5 }, ctx);

      // Both counters run down, so the merge keeps the smaller (fresher) reading of each.
      expect(getEnrichment(ctx).budget).toEqual({
        costUsd: 0.0015,
        remainingUsd: 0.0685,
        resetsInSeconds: 5558,
      });
    });

    it('counts the cost of an attempt whose body was truncated and retried', async () => {
      // OpenAlex truncates under load and still bills the 200. Recording the budget only
      // after a successful parse would drop the failed attempt's cost, under-reporting
      // what the call actually spent.
      const responses = [
        new Response('{"meta": {"count": 5, "per_p', {
          status: 200,
          headers: budgetHeaders({ cost: 0.001, remaining: 0.069, reset: 5560 }),
        }),
        new Response(JSON.stringify({ meta: { count: 5, per_page: 5 }, results: [] }), {
          status: 200,
          headers: budgetHeaders({ cost: 0.001, remaining: 0.068, reset: 5558 }),
        }),
      ];
      let call = 0;
      vi.mocked(globalThis.fetch).mockImplementation(() => {
        const response = responses[call++];
        if (!response) throw new Error('unexpected extra fetch');
        return Promise.resolve(response);
      });
      const service = await getService();
      const ctx = createMockContext();

      await service.search({ entityType: 'works' }, ctx);

      expect(getEnrichment(ctx).budget).toEqual({
        costUsd: 0.002,
        remainingUsd: 0.068,
        resetsInSeconds: 5558,
      });
    });

    it('enriches budget on analyze', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 120372560 }, group_by: [] }), {
          status: 200,
          headers: budgetHeaders({ cost: 0.0001, remaining: 0.0688, reset: 5554 }),
        }),
      );
      const service = await getService();
      const ctx = createMockContext();

      await service.analyze({ entityType: 'works', groupBy: 'publication_year' }, ctx);

      expect(getEnrichment(ctx).budget).toMatchObject({ costUsd: 0.0001, remainingUsd: 0.0688 });
    });

    it('enriches budget on autocomplete', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: budgetHeaders({ cost: 0.0001, remaining: 0.0687, reset: 5553 }),
        }),
      );
      const service = await getService();
      const ctx = createMockContext();

      await service.autocomplete({ entityType: 'authors', query: 'einstein' }, ctx);

      expect(getEnrichment(ctx).budget).toMatchObject({ costUsd: 0.0001, remainingUsd: 0.0687 });
    });

    it('omits budget when the response carries no rate-limit headers', async () => {
      const service = await getService();
      const ctx = createMockContext();

      await service.search({ entityType: 'works' }, ctx);

      expect(getEnrichment(ctx)).not.toHaveProperty('budget');
    });

    it('omits budget when the header set is incomplete', async () => {
      // A cost with no budget to weigh it against is worse than no reading at all.
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ meta: { count: 1, per_page: 25 }, results: [] }), {
          status: 200,
          headers: { 'x-ratelimit-cost-usd': '0.001' },
        }),
      );
      const service = await getService();
      const ctx = createMockContext();

      await service.search({ entityType: 'works' }, ctx);

      expect(getEnrichment(ctx)).not.toHaveProperty('budget');
    });

    it('keeps each request context on its own running total', async () => {
      vi.mocked(globalThis.fetch).mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ meta: { count: 1, per_page: 25 }, results: [] }), {
            status: 200,
            headers: budgetHeaders({ cost: 0.001, remaining: 0.05, reset: 100 }),
          }),
        ),
      );
      const service = await getService();
      const first = createMockContext();
      const second = createMockContext();

      await service.search({ entityType: 'works' }, first);
      await service.search({ entityType: 'works' }, second);

      expect(getEnrichment(first).budget).toMatchObject({ costUsd: 0.001 });
      expect(getEnrichment(second).budget).toMatchObject({ costUsd: 0.001 });
    });
  });

  /**
   * OpenAlex answers a filter naming a merged-away ID with the surviving record and names each
   * such ID in `meta.merged_ids` — on a list page and on a `group_by` page alike, a nested one
   * included. The service carries the well-formed pairs on both and adds no key when OpenAlex
   * sends none. (gh #155)
   */
  describe('merged IDs in list meta (gh #155)', () => {
    const W_MERGE = {
      id: 'https://openalex.org/W4298487478',
      merge_into_id: 'https://openalex.org/W83951533',
    };
    const A_MERGE = {
      id: 'https://openalex.org/A5107411446',
      merge_into_id: 'https://openalex.org/A5107863564',
    };
    /** The `meta` keys OpenAlex sends beside `merged_ids` on a list page, as measured live. */
    const upstreamMeta = {
      count: 2,
      db_response_time_ms: 13,
      page: 1,
      per_page: 25,
      groups_count: null,
      cost_usd: 0.0001,
    };
    const records = [
      { id: 'https://openalex.org/W83951533', display_name: 'Survivor' },
      { id: 'https://openalex.org/W2905407753', display_name: 'Other' },
    ];

    async function listMeta(meta: Record<string, unknown>) {
      routeFetch({ '/works': () => jsonResponse({ meta, results: records }) });
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', filters: { openalex: 'W4298487478|W2905407753' } },
        createMockContext(),
      );
      return result.meta;
    }

    async function analyzeMeta(meta: Record<string, unknown>, groupBy = 'publication_year') {
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta,
            group_by: [{ key: '2020', key_display_name: '2020', count: 75 }],
          }),
      });
      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy, filters: { 'authorships.author.id': 'A5107411446' } },
        createMockContext(),
      );
      return result.meta;
    }

    it('adds no merged_ids key to a list page OpenAlex sent none on', async () => {
      const meta = await listMeta({ ...upstreamMeta, next_cursor: null });
      expect(meta).not.toHaveProperty('merged_ids');
      expect(meta).toMatchObject({ count: 2, per_page: 25, next_cursor: null });
    });

    it('carries a list page’s merged_ids pairs as OpenAlex sent them', async () => {
      const meta = await listMeta({ ...upstreamMeta, merged_ids: [W_MERGE] });
      expect(meta.merged_ids).toEqual([W_MERGE]);
      expect(meta).toMatchObject({ count: 2, per_page: 25, next_cursor: null });
    });

    it('keeps every pair of a batch naming several merged-away IDs, in upstream order', async () => {
      const second = {
        id: 'https://openalex.org/W4302314821',
        merge_into_id: 'https://openalex.org/W1874710839',
      };
      const meta = await listMeta({ ...upstreamMeta, merged_ids: [W_MERGE, second] });
      expect(meta.merged_ids).toEqual([W_MERGE, second]);
    });

    it('keeps only well-formed pairs, with no other keys, and no key when none is', async () => {
      const meta = await listMeta({
        ...upstreamMeta,
        merged_ids: [
          { ...W_MERGE, merge_date: '2025-03-04' },
          { id: 'https://openalex.org/W1' },
          { id: 7, merge_into_id: 'https://openalex.org/W2' },
          'https://openalex.org/W3',
          null,
        ],
      });
      expect(meta.merged_ids).toEqual([W_MERGE]);

      for (const malformed of [[], {}, 'W4298487478', null, [{ id: 'https://openalex.org/W1' }]]) {
        expect(await listMeta({ ...upstreamMeta, merged_ids: malformed })).not.toHaveProperty(
          'merged_ids',
        );
      }
    });

    it('carries merged_ids from the drawn page of a sample, beside the population count', async () => {
      routeFetch({
        '/works': (url) =>
          url.searchParams.has('sample')
            ? jsonResponse({ meta: { ...upstreamMeta, merged_ids: [A_MERGE] }, results: records })
            : jsonResponse({ meta: { count: 75, per_page: 1 }, results: [] }),
      });
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', filters: { 'authorships.author.id': 'A5107411446' }, sample: 2 },
        createMockContext(),
      );
      expect(result.meta).toMatchObject({ count: 75, merged_ids: [A_MERGE] });
    });

    it('returns no merged_ids on a singleton lookup, whose response carries none', async () => {
      routeFetch({
        '/works/W4298487478': () =>
          jsonResponse({ id: 'https://openalex.org/W83951533', display_name: 'Survivor' }),
      });
      const service = await getService();
      const result = await service.search(
        { entityType: 'works', id: 'W4298487478' },
        createMockContext(),
      );
      expect(result.meta).toEqual({ count: 1, per_page: 1, next_cursor: null });
    });

    it('adds no merged_ids key to a group_by page OpenAlex sent none on', async () => {
      const meta = await analyzeMeta({ count: 75, groups_count: 1 });
      expect(meta).toEqual({ count: 75, groups_count: 1, next_cursor: null });
    });

    it.each([
      ['a single-field', 'publication_year'],
      ['a nested', 'publication_year,type'],
    ])('carries the merged_ids of %s group_by page', async (_label, groupBy) => {
      const meta = await analyzeMeta(
        { count: 75, groups_count: 1, merged_ids: [A_MERGE], cost_usd: 0.0001 },
        groupBy,
      );
      expect(meta).toEqual({
        count: 75,
        groups_count: 1,
        next_cursor: null,
        merged_ids: [A_MERGE],
      });
    });

    it('carries merged_ids on a key-ordered group_by walk beside its cursor', async () => {
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta: { count: 75, groups_count: 1, next_cursor: 'IjE5OTYi', merged_ids: [A_MERGE] },
            group_by: [{ key: '1996', key_display_name: '1996', count: 1 }],
          }),
      });
      const service = await getService();
      const result = await service.analyze(
        {
          entityType: 'works',
          groupBy: 'publication_year',
          filters: { 'authorships.author.id': 'A5107411446' },
          order: 'key',
        },
        createMockContext(),
      );
      expect(result.meta).toEqual({
        count: 75,
        groups_count: 1,
        next_cursor: 'IjE5OTYi',
        merged_ids: [A_MERGE],
      });
    });

    it('keeps only the well-formed pairs of a group_by page', async () => {
      const meta = await analyzeMeta({
        count: 75,
        groups_count: 1,
        merged_ids: [A_MERGE, { id: 'https://openalex.org/A1', merge_into_id: null }],
      });
      expect(meta.merged_ids).toEqual([A_MERGE]);
      expect(
        await analyzeMeta({ count: 75, groups_count: 1, merged_ids: [{ id: 1 }] }),
      ).not.toHaveProperty('merged_ids');
    });
  });

  /**
   * OpenAlex stops a list or `group_by` query after 5 seconds and answers HTTP 200 with what it had
   * found by then, marked `meta.timed_out: true`; a complete answer has no such key. A sample is two
   * requests, the draw and the population count, and either can be the stopped one. (gh #186)
   */
  describe('timed-out answers (gh #186)', () => {
    /** `meta` of a stopped list, as OpenAlex sent it on 2026-12-29. */
    const listMeta = {
      count: 167_111,
      db_response_time_ms: 5119,
      page: null,
      per_page: 5,
      next_cursor: 'IlsyLjMyNjIzNDNd',
      groups_count: null,
      timed_out: true,
      cost_usd: 0.001,
    };
    /** `meta` of a stopped, uncursored `group_by`, which carries no `next_cursor` key. */
    const groupMeta = {
      count: 160_162,
      db_response_time_ms: 5166,
      page: 1,
      per_page: 3,
      groups_count: 1,
      timed_out: true,
      cost_usd: 0.001,
    };
    const records = [{ id: 'https://openalex.org/W1704443501', display_name: 'A work' }];
    const { timed_out: _list, ...completeListMeta } = listMeta;
    const { timed_out: _group, ...completeGroupMeta } = groupMeta;

    async function searchWith(meta: Record<string, unknown>) {
      routeFetch({ '/works': () => jsonResponse({ meta, results: records }) });
      return (await getService()).search(
        { entityType: 'works', filters: { 'fulltext.search.exact': '"publ* hous*"' } },
        createMockContext(),
      );
    }

    async function analyzeWith(meta: Record<string, unknown>) {
      routeFetch({
        '/works': () =>
          jsonResponse({ meta, group_by: [{ key: '2025', key_display_name: '2025', count: 9 }] }),
      });
      return (await getService()).analyze(
        { entityType: 'works', groupBy: 'publication_year' },
        createMockContext(),
      );
    }

    it('carries the flag of a stopped list, and next_cursor as OpenAlex sent it', async () => {
      const { meta, stoppedSampleRequest } = await searchWith(listMeta);
      expect(meta).toMatchObject({
        count: 167_111,
        next_cursor: 'IlsyLjMyNjIzNDNd',
        timed_out: true,
      });
      expect(stoppedSampleRequest).toBeUndefined();
    });

    it('carries the flag of a stopped group_by', async () => {
      expect((await analyzeWith(groupMeta)).meta).toEqual({
        count: 160_162,
        groups_count: 1,
        next_cursor: null,
        timed_out: true,
      });
    });

    it('adds no key to a complete answer, nor for any value but true', async () => {
      expect((await searchWith(completeListMeta)).meta).not.toHaveProperty('timed_out');
      expect((await analyzeWith(completeGroupMeta)).meta).not.toHaveProperty('timed_out');
      for (const timed_out of [false, null, 'true', 1]) {
        expect((await searchWith({ ...listMeta, timed_out })).meta).not.toHaveProperty('timed_out');
        expect((await analyzeWith({ ...groupMeta, timed_out })).meta).not.toHaveProperty(
          'timed_out',
        );
      }
    });

    it.each([
      ['both requests', true, true, true, undefined],
      ['the draw alone', true, false, true, 'draw'],
      ['the population count alone', false, true, true, 'count'],
      ['neither request', false, false, undefined, undefined],
    ] as const)(
      'reads a sample with %s stopped',
      async (_label, drawStopped, countStopped, timedOut, stopped) => {
        routeFetch({
          '/works': (url) =>
            url.searchParams.has('sample')
              ? jsonResponse({
                  meta: { count: 50, per_page: 25, ...(drawStopped && { timed_out: true }) },
                  results: records,
                })
              : jsonResponse({
                  meta: { count: 176_194, per_page: 1, ...(countStopped && { timed_out: true }) },
                  results: records,
                }),
        });
        const result = await (await getService()).search(
          { entityType: 'works', filters: { type: 'article' }, sample: 50, perPage: 25 },
          createMockContext(),
        );
        expect(result.meta.count).toBe(176_194);
        expect(result.meta.timed_out).toBe(timedOut);
        expect('timed_out' in result.meta).toBe(timedOut === true);
        expect(result.stoppedSampleRequest).toBe(stopped);
      },
    );
  });

  // --- Autocomplete ---

  describe('autocomplete', () => {
    it('uses entity-specific path when entityType provided', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ results: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.autocomplete({ entityType: 'authors', query: 'smith' }, createMockContext());
      expect(lastFetchUrl().pathname).toBe('/autocomplete/authors');
      expect(lastFetchUrl().searchParams.get('q')).toBe('smith');
    });

    it('uses cross-entity path when entityType omitted', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ results: [] }), { status: 200 }),
      );
      const service = await getService();
      await service.autocomplete({ query: 'harvard' }, createMockContext());
      expect(lastFetchUrl().pathname).toBe('/autocomplete');
    });

    /**
     * Cross-entity autocomplete also matches five kinds of record that are values of a works
     * filter rather than entities, each row naming its filter in `filter_key`. Rows are as OpenAlex
     * answered `germany`, `climate action`, `cc by`, `English`, and `retracted`. (gh #192)
     */
    describe('filter-value rows (gh #192)', () => {
      const country = {
        id: 'https://openalex.org/countries/DE',
        short_id: 'countries/DE',
        display_name: 'Germany',
        hint: 'country in Central Europe',
        cited_by_count: 229795825,
        works_count: 9291111,
        entity_type: 'country',
        external_id: 'DE',
        filter_key: 'authorships.countries',
      };
      const license = {
        id: 'https://openalex.org/licenses/cc-by',
        short_id: 'licenses/cc-by',
        display_name: 'CC BY',
        hint: 'Enables reusers to distribute, remix, adapt, and build upon the material in any medium or format, so long as attribution is given to the creator.',
        cited_by_count: 383559245,
        works_count: 34496780,
        entity_type: 'license',
        external_id: null,
        filter_key: 'locations.license',
      };
      const sdg = {
        id: 'https://openalex.org/sdgs/13',
        short_id: 'sdgs/13',
        display_name: 'Climate action',
        hint: 'Take urgent action to combat climate change and its impacts.',
        cited_by_count: 93749211,
        works_count: 4907332,
        entity_type: 'sdg',
        external_id: 'https://metadata.un.org/sdg/13',
        filter_key: 'sustainable_development_goals.id',
      };
      const workType = {
        id: 'https://openalex.org/types/retraction',
        short_id: 'types/retraction',
        display_name: 'retraction',
        hint: 'A notice that formally withdraws an earlier work and explains why, with a reference to the work being retracted.',
        cited_by_count: 45276,
        works_count: 63205,
        entity_type: 'type',
        external_id: null,
        filter_key: 'type',
      };
      const language = {
        id: 'https://openalex.org/languages/en',
        short_id: 'Nones/en',
        display_name: 'English',
        hint: null,
        cited_by_count: 3270010567,
        works_count: 245924328,
        entity_type: null,
        external_id: null,
        filter_key: 'language',
      };
      const filterSuggestion = {
        id: true,
        display_name: true,
        cited_by_count: 0,
        entity_type: 'filter',
        external_id: null,
        filter_key: 'is_retracted',
      };
      const funder = {
        id: 'https://openalex.org/F4320320879',
        short_id: 'funders/F4320320879',
        display_name: 'Deutsche Forschungsgemeinschaft',
        hint: 'German research funding organisation',
        cited_by_count: 47029463,
        works_count: 1380102,
        entity_type: 'funder',
        external_id: 'https://ror.org/018mejw64',
        filter_key: 'awards.funder_id',
      };

      async function crossEntityRows(rows: unknown[]) {
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(jsonResponse({ meta: { count: rows.length }, results: rows })),
        );
        const service = await getService();
        const { results } = await service.autocomplete({ query: 'germany' }, createMockContext());
        return results;
      }

      it.each([
        ['country', country, 'authorships.countries'],
        ['license', license, 'locations.license'],
        ['sdg', sdg, 'sustainable_development_goals.id'],
        ['type', workType, 'type'],
        ['language', language, 'language'],
      ])('keeps a %s row with its filter key', async (entityType, row, filterKey) => {
        const [match, ...rest] = await crossEntityRows([row]);
        expect(rest).toEqual([]);
        expect(match).toMatchObject({
          id: row.id,
          display_name: row.display_name,
          entity_type: entityType,
          external_id: row.external_id,
          filter_key: filterKey,
          hint: row.hint,
          works_count: row.works_count,
        });
      });

      it('keeps the rows in OpenAlex order and gives a filter key to none of the searchable types', async () => {
        const results = await crossEntityRows([country, funder, sdg]);
        expect(results.map((r) => r.id)).toEqual([country.id, funder.id, sdg.id]);
        expect(results[1]).not.toHaveProperty('filter_key');
      });

      it.each([
        ['a filter suggestion', filterSuggestion],
        ['a null type that is not a language', { ...language, filter_key: 'is_oa' }],
        [
          'a type OpenAlex adds later',
          { ...sdg, entity_type: 'concept', filter_key: 'concepts.id' },
        ],
        ['an award', { ...funder, entity_type: 'award', filter_key: 'awards.id' }],
      ])('drops %s', async (_label, row) => {
        const results = await crossEntityRows([row, funder]);
        expect(results.map((r) => r.id)).toEqual([funder.id]);
      });

      it('gives no filter key to a row of a typed search', async () => {
        vi.mocked(globalThis.fetch).mockResolvedValue(jsonResponse({ results: [funder] }));
        const service = await getService();
        const { results } = await service.autocomplete(
          { entityType: 'funders', query: 'Deutsche' },
          createMockContext(),
        );
        expect(results).toHaveLength(1);
        expect(results[0]).not.toHaveProperty('filter_key');
      });
    });

    /**
     * OpenAlex leaves pulled works (retracted, withdrawn, or removed) out of a name search unless
     * asked, and marks none of them on a row. A search that can list works asks for them, then
     * looks its works up again under `is_pulled:true`. The rows and the second answer are
     * OpenAlex's own for "Pluripotency of mesenchymal stem cells derived from adult marrow".
     * (gh #188)
     */
    describe('pulled works (gh #188)', () => {
      const pulledWork = {
        id: 'https://openalex.org/W2158048826',
        display_name:
          'RETRACTED ARTICLE: Pluripotency of mesenchymal stem cells derived from adult marrow',
        hint: 'Yuehua Jiang, Balkrishna Jahagirdar, Richard Lee Reinhardt, et al.',
        cited_by_count: 6295,
        works_count: null,
        entity_type: 'work',
        external_id: 'https://doi.org/10.1038/nature00870',
        filter_key: 'id',
      };
      const erratum = {
        ...pulledWork,
        id: 'https://openalex.org/W2600267247',
        display_name: 'Erratum: Pluripotency of mesenchymal stem cells derived from adult marrow',
        cited_by_count: 44,
        external_id: 'https://doi.org/10.1038/nature05812',
      };
      const author = {
        id: 'https://openalex.org/A5022021627',
        display_name: 'B. F. Schutz',
        hint: null,
        cited_by_count: 114591,
        works_count: 680,
        entity_type: 'author',
        external_id: null,
        filter_key: 'authorships.author.id',
      };
      const TITLE = 'Pluripotency of mesenchymal stem cells';
      const isCheck = (url: URL) => !url.searchParams.has('q');
      const CHECK = 'is_pulled:true,openalex:W2158048826|W2600267247';

      /** Answer the name search with `rows`, and the check that follows it with `check`. */
      function routeSearch(rows: unknown[], check: () => Response): void {
        const answer = (url: URL) => (isCheck(url) ? check() : jsonResponse({ results: rows }));
        routeFetch({ '/autocomplete': answer, '/autocomplete/works': answer });
      }
      const sentUrls = () =>
        vi.mocked(globalThis.fetch).mock.calls.map(([input]) => new URL(String(input)));

      it.each([
        ['under entity_type works', { entityType: 'works', query: TITLE }, '/autocomplete/works'],
        ['with no entity_type', { query: TITLE }, '/autocomplete'],
      ] as const)('lists and marks a pulled work %s', async (_label, params, path) => {
        routeSearch([pulledWork, erratum], () => jsonResponse({ results: [pulledWork] }));
        const service = await getService();

        const result = await service.autocomplete(params, createMockContext());

        expect(result.results.map((r) => [r.id, r.is_pulled])).toEqual([
          [pulledWork.id, true],
          [erratum.id, undefined],
        ]);
        expect(result.results[1]).not.toHaveProperty('is_pulled');
        expect(Object.keys(result)).toEqual(['results']);
        const [search, check, ...more] = sentUrls();
        expect(more).toEqual([]);
        expect(search?.pathname).toBe(path);
        expect(search?.searchParams.get('include_pulled')).toBe('true');
        // No `q`: OpenAlex ignores `filter` beside a `q` it reads an identifier in.
        expect(check?.pathname).toBe('/autocomplete/works');
        expect(check?.searchParams.has('q')).toBe(false);
        expect(check?.searchParams.get('filter')).toBe(CHECK);
      });

      it('keeps the caller filters on the search and out of the check', async () => {
        routeSearch([pulledWork, erratum], () => jsonResponse({ results: [pulledWork] }));
        const service = await getService();

        await service.autocomplete(
          { entityType: 'works', query: TITLE, filters: { year: '2002' } },
          createMockContext(),
        );

        const [search, check] = sentUrls();
        expect(search?.searchParams.get('filter')).toBe('publication_year:2002');
        expect(search?.searchParams.get('include_pulled')).toBe('true');
        expect(check?.searchParams.get('filter')).toBe(CHECK);
      });

      it('checks the works alone among mixed rows', async () => {
        routeSearch([author, pulledWork], () => jsonResponse({ results: [pulledWork] }));
        const service = await getService();

        const { results } = await service.autocomplete({ query: TITLE }, createMockContext());

        expect(results.map((r) => r.is_pulled)).toEqual([undefined, true]);
        expect(sentUrls()[1]?.searchParams.get('filter')).toBe(
          'is_pulled:true,openalex:W2158048826',
        );
      });

      it.each([
        ['no work among cross-type rows', { query: 'machine learning' }, [author]],
        ['no rows', { entityType: 'works', query: TITLE }, []],
        ['another entity_type', { entityType: 'authors', query: 'Schutz' }, [author]],
      ] as const)('sends one request on %s', async (_label, params, rows) => {
        const answer = () => jsonResponse({ results: rows });
        routeFetch({
          '/autocomplete': answer,
          '/autocomplete/works': answer,
          '/autocomplete/authors': answer,
        });
        const service = await getService();

        const result = await service.autocomplete(params, createMockContext());

        expect(Object.keys(result)).toEqual(['results']);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(lastFetchUrl().searchParams.has('include_pulled')).toBe(
          params !== undefined && !('entityType' in params && params.entityType === 'authors'),
        );
      });

      it.each([
        ['an outage', () => jsonResponse({ error: 'down' }, 503), 'upstream_unavailable', 3],
        [
          'a request OpenAlex starts refusing',
          () =>
            jsonResponse({ error: 'Invalid query parameters error.', message: 'q needed' }, 400),
          'upstream_invalid_params_other',
          1,
        ],
        [
          'a spent budget',
          () =>
            jsonResponse({ error: 'Rate limit exceeded', message: 'Insufficient budget.' }, 429),
          'upstream_budget_exhausted',
          1,
        ],
        ['a forbidden request', () => jsonResponse({ error: 'no' }, 403), 'upstream_forbidden', 1],
        ['a page of HTML', () => new Response('<html></html>'), 'upstream_unavailable', 3],
        ['an answer with no results list', () => jsonResponse({}), 'upstream_unavailable', 1],
      ])(
        'keeps the rows and the reason when the check meets %s',
        async (_l, check, reason, tries) => {
          vi.useFakeTimers();
          routeSearch([pulledWork, erratum], check);
          const service = await getService();

          const pending = service.autocomplete({ query: TITLE }, createMockContext());
          await vi.runAllTimersAsync();
          const result = await pending;

          expect(result.results.map((r) => r.id)).toEqual([pulledWork.id, erratum.id]);
          expect(result.results.some((r) => 'is_pulled' in r)).toBe(false);
          expect(result.pulledCheckFailedReason).toBe(reason);
          expect(sentUrls().filter(isCheck)).toHaveLength(tries);
        },
      );

      /** Route the search to answer after `searchMs`, and the check to never answer. */
      function hangCheck(searchMs: number, onCheck: () => void = () => {}): void {
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          if (isCheck(new URL(String(input)))) {
            onCheck();
            return new Promise((_resolve, reject) => {
              const signal = init?.signal;
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return new Promise((resolve) => {
            setTimeout(() => resolve(jsonResponse({ results: [pulledWork] })), searchMs);
          });
        });
      }

      it('settles the search and a hung check within a deadline the call already has', async () => {
        vi.useFakeTimers();
        hangCheck(9_000);
        const service = await getService();
        const startedAt = Date.now();
        let settledAt = 0;

        const pending = service
          .autocomplete({ query: TITLE }, createMockContext(), 12_000)
          .finally(() => {
            settledAt = Date.now();
          });
        await vi.runAllTimersAsync();

        await expect(pending).resolves.toMatchObject({
          results: [{ id: pulledWork.id }],
          pulledCheckFailedReason: 'upstream_timeout',
        });
        // The check's own 5 s would run to 14 s.
        expect(settledAt - startedAt).toBeLessThanOrEqual(12_000);
        expect(settledAt - startedAt).toBeGreaterThan(9_000);
      });

      it.each([
        ['what is left of 45 s', 21, 45_000, 1],
        ['no request once 45 s have passed', 25, 50_000, 0],
      ])(
        'waits out a throttled search, then gives the check %s',
        async (_label, retryAfter, limitMs, checks) => {
          vi.useFakeTimers();
          let searches = 0;
          vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
            if (isCheck(new URL(String(input)))) {
              return new Promise((_resolve, reject) => {
                const signal = init?.signal;
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
              });
            }
            searches += 1;
            return Promise.resolve(
              searches < 3
                ? new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
                    status: 429,
                    headers: { 'Retry-After': String(retryAfter) },
                  })
                : jsonResponse({ results: [pulledWork] }),
            );
          });
          const service = await getService();
          const startedAt = Date.now();
          let settledAt = 0;

          const pending = service
            .autocomplete({ query: TITLE }, createMockContext())
            .finally(() => {
              settledAt = Date.now();
            });
          const outcome = expect(pending).resolves.toMatchObject({
            results: [{ id: pulledWork.id }],
            pulledCheckFailedReason: 'upstream_timeout',
          });
          await vi.runAllTimersAsync();

          await outcome;
          expect(settledAt - startedAt).toBeLessThanOrEqual(limitMs);
          expect(settledAt - startedAt).toBeGreaterThanOrEqual(2_000 * retryAfter);
          expect(sentUrls().filter(isCheck)).toHaveLength(checks);
        },
      );

      it('returns the rows 5 s after the search when the check hangs', async () => {
        vi.useFakeTimers();
        hangCheck(200);
        const service = await getService();
        const startedAt = Date.now();
        let settledAt = 0;

        const pending = service.autocomplete({ query: TITLE }, createMockContext()).finally(() => {
          settledAt = Date.now();
        });
        await vi.runAllTimersAsync();

        await expect(pending).resolves.toMatchObject({
          results: [{ id: pulledWork.id }],
          pulledCheckFailedReason: 'upstream_timeout',
        });
        expect(settledAt - startedAt).toBeLessThanOrEqual(5_200);
      });

      it('ends the call when the caller cancels during the check', async () => {
        const controller = new AbortController();
        hangCheck(0, () => setTimeout(() => controller.abort(), 0));
        const service = await getService();

        await expect(
          service.autocomplete({ query: TITLE }, createMockContext({ signal: controller.signal })),
        ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      });

      it('fails the call, with no check sent, when the search itself fails', async () => {
        routeFetch({ '/autocomplete': () => jsonResponse({ error: 'no' }, 403) });
        const service = await getService();

        await expect(
          service.autocomplete({ query: TITLE }, createMockContext()),
        ).rejects.toMatchObject({ data: { reason: 'upstream_forbidden' } });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['marks the pulled works', () => jsonResponse({ results: [pulledWork] }), true, undefined],
        [
          'keeps a failed check apart from the missed ID',
          () => jsonResponse({ error: 'no' }, 403),
          undefined,
          'upstream_forbidden',
        ],
      ])('%s of a name search that follows an ID miss', async (_label, check, mark, reason) => {
        const answer = (url: URL) =>
          isCheck(url) ? check() : jsonResponse({ results: [pulledWork] });
        routeFetch({
          '/works/W99999999999': html404,
          '/autocomplete': answer,
          '/autocomplete/works': answer,
        });
        const service = await getService();

        const result = await service.resolveIdentifier(
          { entityTypes: ['works'], id: 'W99999999999', scheme: 'openalex', mayBeName: true },
          createMockContext(),
          { query: 'W99999999999' },
        );

        expect(result.results.map((r) => r.is_pulled)).toEqual([mark]);
        expect(result.nameFallback).toEqual({});
        expect(result.pulledCheckFailedReason).toBe(reason);
      });
    });

    /**
     * With no entity type, OpenAlex searches a name of five characters or fewer only among authors,
     * institutions, countries, and licenses, so a journal's short name never finds the journal. A
     * source lookup runs beside such a search. The rows are OpenAlex's own for `BMJ`. (gh #191)
     */
    describe('source lookup on a short name (gh #191)', () => {
      const institution = {
        id: 'https://openalex.org/I4391767969',
        display_name: 'BMJ Group (United Kingdom)',
        hint: 'London, UK',
        cited_by_count: 1034161,
        works_count: 15323,
        entity_type: 'institution',
        external_id: 'https://ror.org/05m5x8198',
        filter_key: 'authorships.institutions.lineage',
      };
      const journal = {
        id: 'https://openalex.org/S4393911389',
        display_name: 'BMJ',
        hint: 'BMJ',
        cited_by_count: 4053021,
        works_count: 389074,
        entity_type: 'source',
        external_id: '0007-1447',
        filter_key: 'primary_location.source.id',
      };
      const secondRecord = {
        ...journal,
        id: 'https://openalex.org/S4393917726',
        works_count: 67151,
        external_id: '1756-1833',
      };
      const bmjOpen = {
        ...journal,
        id: 'https://openalex.org/S79054089',
        display_name: 'BMJ Open',
        external_id: '2044-6055',
      };
      const requestsSent = () =>
        vi.mocked(globalThis.fetch).mock.calls.map(([input]) => {
          const url = new URL(String(input));
          url.searchParams.delete('api_key');
          return `${url.pathname}${url.search}`;
        });

      function route(rows: unknown[], sources: () => Response): void {
        routeFetch({
          '/autocomplete': () => jsonResponse({ results: rows }),
          '/autocomplete/sources': sources,
        });
      }
      const bmjSources = () => jsonResponse({ results: [journal, secondRecord, bmjOpen] });

      it('adds the first source, and any other of its name, after the cross-type rows', async () => {
        route([institution], bmjSources);
        const service = await getService();

        const result = await service.autocomplete({ query: 'BMJ' }, createMockContext());

        expect(result.results.map((r) => r.id)).toEqual([
          institution.id,
          journal.id,
          secondRecord.id,
        ]);
        expect(result.shortName).toEqual({ sourceMatches: 2 });
        expect(requestsSent()).toEqual([
          '/autocomplete?q=BMJ&include_pulled=true',
          '/autocomplete/sources?q=BMJ',
        ]);
      });

      it('sends the lookup before the search answers', async () => {
        let answerSearch: (response: Response) => void = () => {};
        const sent: string[] = [];
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const { pathname } = new URL(String(input));
          sent.push(pathname);
          return pathname === '/autocomplete'
            ? new Promise((resolve) => {
                answerSearch = resolve;
              })
            : Promise.resolve(bmjSources());
        });
        const service = await getService();

        const pending = service.autocomplete({ query: 'BMJ' }, createMockContext());
        await vi.waitFor(() => expect(sent).toEqual(['/autocomplete', '/autocomplete/sources']));
        answerSearch(jsonResponse({ results: [institution] }));

        expect((await pending).results).toHaveLength(3);
      });

      it('sends the query as given, untrimmed, on both requests', async () => {
        route([], () => jsonResponse({ results: [] }));
        const service = await getService();
        await service.autocomplete({ query: ' BMJ ' }, createMockContext());
        expect(
          vi
            .mocked(globalThis.fetch)
            .mock.calls.map(([input]) => new URL(String(input)).searchParams.get('q')),
        ).toEqual([' BMJ ', ' BMJ ']);
      });

      it('repeats no row the search already returned', async () => {
        route([institution, journal], bmjSources);
        const service = await getService();
        const result = await service.autocomplete({ query: 'BMJ' }, createMockContext());
        expect(result.results.map((r) => r.id)).toEqual([
          institution.id,
          journal.id,
          secondRecord.id,
        ]);
        expect(result.shortName).toEqual({ sourceMatches: 2 });
      });

      it.each([
        ['no source matched', []],
        ['every source match is empty', [{ ...journal, works_count: 0 }]],
      ])('says none was added when %s', async (_label, sources) => {
        route([institution], () => jsonResponse({ results: sources }));
        const service = await getService();
        const result = await service.autocomplete({ query: 'KDD' }, createMockContext());
        expect(result.results.map((r) => r.id)).toEqual([institution.id]);
        expect(result.shortName).toEqual({ sourceMatches: 0 });
      });

      it.each([
        ['a longer name', { query: 'Lancet' }, '/autocomplete'],
        ['a short name padded past five characters', { query: 'Cell  ' }, '/autocomplete'],
        [
          'a short name under an entity_type',
          { entityType: 'authors', query: 'BMJ' },
          '/autocomplete/authors',
        ],
      ] as const)('sends no source lookup for %s', async (_label, params, path) => {
        routeFetch({ [path]: () => jsonResponse({ results: [institution] }) });
        const service = await getService();
        const result = await service.autocomplete(params, createMockContext());
        expect(result.results).toHaveLength(1);
        expect(result).not.toHaveProperty('shortName');
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['an outage', () => jsonResponse({ error: 'down' }, 503), 'upstream_unavailable'],
        ['a refusal', () => jsonResponse({ error: 'no' }, 403), 'upstream_forbidden'],
        ['a malformed answer', () => jsonResponse({ results: 'none' }), 'upstream_unavailable'],
      ])('keeps the rows and the reason when the lookup meets %s', async (_l, sources, reason) => {
        vi.useFakeTimers();
        route([institution], sources);
        const service = await getService();
        const pending = service.autocomplete({ query: 'BMJ' }, createMockContext());
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.results.map((r) => r.id)).toEqual([institution.id]);
        expect(result.shortName).toEqual({ failedReason: reason, sourceMatches: 0 });
      });

      /** A fetch only an abort of its signal ends. */
      const hang = (init: RequestInit | undefined): Promise<Response> =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });

      it('keeps the rows when a hung lookup meets a deadline shorter than its own 5 s', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
          new URL(String(input)).pathname === '/autocomplete'
            ? Promise.resolve(jsonResponse({ results: [institution] }))
            : hang(init),
        );
        const service = await getService();
        const startedAt = Date.now();
        let settledAt = 0;
        const pending = service
          .autocomplete({ query: 'BMJ' }, createMockContext(), 3_000)
          .finally(() => {
            settledAt = Date.now();
          });
        await vi.runAllTimersAsync();
        await expect(pending).resolves.toMatchObject({
          results: [{ id: institution.id }],
          shortName: { failedReason: 'upstream_timeout' },
        });
        expect(settledAt - startedAt).toBeLessThanOrEqual(3_000);
      });

      it('waits out a throttled search of a short name for as long as OpenAlex asks', async () => {
        vi.useFakeTimers();
        let searches = 0;
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          if (new URL(String(input)).pathname !== '/autocomplete') {
            return Promise.resolve(jsonResponse({ results: [] }));
          }
          searches += 1;
          return Promise.resolve(
            searches < 3
              ? new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
                  status: 429,
                  headers: { 'Retry-After': '25' },
                })
              : jsonResponse({ results: [institution] }),
          );
        });
        const service = await getService();
        const outcome = expect(
          service.autocomplete({ query: 'BMJ' }, createMockContext()),
        ).resolves.toMatchObject({ results: [{ id: institution.id }] });
        await vi.runAllTimersAsync();
        await outcome;
        expect(searches).toBe(3);
      });

      it('returns the rows within 5 s when the lookup hangs', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
          new URL(String(input)).pathname === '/autocomplete'
            ? Promise.resolve(jsonResponse({ results: [institution] }))
            : hang(init),
        );
        const service = await getService();
        const startedAt = Date.now();
        let settledAt = 0;
        const pending = service.autocomplete({ query: 'BMJ' }, createMockContext()).finally(() => {
          settledAt = Date.now();
        });
        await vi.runAllTimersAsync();
        await expect(pending).resolves.toMatchObject({
          results: [{ id: institution.id }],
          shortName: { failedReason: 'upstream_timeout' },
        });
        expect(settledAt - startedAt).toBeLessThanOrEqual(5_000);
      });

      it('fails at once with the search, ending a lookup still in flight', async () => {
        let lookupSignal: AbortSignal | null | undefined;
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          if (new URL(String(input)).pathname === '/autocomplete') {
            return Promise.resolve(jsonResponse({ error: 'no' }, 403));
          }
          lookupSignal = init?.signal;
          return hang(init);
        });
        const service = await getService();

        // Unbounded by a timer, so a call that waited on the lookup would hang the test.
        await expect(
          service.autocomplete({ query: 'BMJ' }, createMockContext()),
        ).rejects.toMatchObject({ data: { reason: 'upstream_forbidden' } });
        expect(lookupSignal?.aborted).toBe(true);
      });

      it('ends the call when the caller cancels during the lookup', async () => {
        const controller = new AbortController();
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          if (new URL(String(input)).pathname === '/autocomplete') {
            return Promise.resolve(jsonResponse({ results: [institution] }));
          }
          setTimeout(() => controller.abort(), 0);
          return hang(init);
        });
        const service = await getService();

        await expect(
          service.autocomplete({ query: 'BMJ' }, createMockContext({ signal: controller.signal })),
        ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      });

      it('runs beside the name search a missed ID falls back to', async () => {
        routeFetch({
          '/publishers/P53': html404,
          '/autocomplete': () => jsonResponse({ results: [] }),
          '/autocomplete/sources': () => jsonResponse({ results: [journal] }),
        });
        const service = await getService();

        const result = await service.resolveIdentifier(
          { entityTypes: ['publishers'], id: 'P53', scheme: 'openalex', mayBeName: true },
          createMockContext(),
          { query: 'P53' },
        );

        expect(result.results.map((r) => r.id)).toEqual([journal.id]);
        expect(result.nameFallback).toEqual({});
        expect(result.shortName).toEqual({ sourceMatches: 1 });
      });
    });

    /**
     * `/autocomplete/{entity_type}` answers a `q` over 1,000 Unicode code points (holding an
     * ASCII letter) with an HTML 500 on every attempt; cross-entity `/autocomplete` never does.
     * These run through the real `fetchWithTimeout` → `withRetry` → classification path, so the
     * attempt count is the retry loop's own. (gh #81)
     */
    describe('over-long query 500 (gh #81)', () => {
      /** The body OpenAlex returned for a 1,001-character `q` on /autocomplete/authors. */
      const UPSTREAM_500_HTML =
        '<!doctype html>\n<html lang=en>\n<title>500 Internal Server Error</title>\n<h1>Internal Server Error</h1>\n<p>The server encountered an internal error and was unable to complete your request. Either the server is overloaded or there is an error in the application.</p>\n';

      function mockStatus(status: number): void {
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(
            new Response(UPSTREAM_500_HTML, {
              status,
              statusText: status === 500 ? 'Internal Server Error' : 'Service Unavailable',
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }),
          ),
        );
      }

      /** Run one autocomplete under fake timers so a retry loop can't stall the test. */
      async function settle(params: { entityType?: 'authors' | 'works'; query: string }) {
        vi.useFakeTimers();
        const service = await getService();
        const outcome = service.autocomplete(params, createMockContext()).then(
          () => {
            throw new Error('expected autocomplete to reject');
          },
          (error: unknown) =>
            error as { code: number; message: string; data: Record<string, unknown> },
        );
        await vi.runAllTimersAsync();
        return outcome;
      }

      it.each([
        ['1,001 ASCII letters', 'a'.repeat(1001)],
        ['1,001 code points that are 1,402 UTF-16 units', `${'a'.repeat(600)}${'😀'.repeat(401)}`],
        ['a padded name over the bound', `Albert Einstein ${'д'.repeat(990)}`],
      ])('classifies a typed 500 on %s as query_too_long after one attempt', async (_l, query) => {
        mockStatus(500);

        const error = await settle({ entityType: 'authors', query });

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'query_too_long',
            retryable: false,
            path: '/autocomplete/authors',
            statusCode: 500,
          },
        });
        expect(error.message).toMatch(/1,000 characters/);
        expect(error.message).not.toMatch(/failed after/);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['exactly 1,000 code points', 'authors', 'a'.repeat(1000)],
        [
          '801 code points that are 1,002 UTF-16 units',
          'authors',
          `${'a'.repeat(600)}${'😀'.repeat(201)}`,
        ],
        ['a short name', 'works', 'groundwater'],
      ] as const)(
        'keeps a typed 500 on %s as retried upstream_unavailable',
        async (_label, entityType, query) => {
          mockStatus(500);

          const error = await settle({ entityType, query });

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'upstream_unavailable', statusCode: 500 },
          });
          expect(error.data.retryable).toBeUndefined();
          expect(globalThis.fetch).toHaveBeenCalledTimes(3);
        },
      );

      it('keeps a cross-entity 500 on an over-long query as retried upstream_unavailable', async () => {
        mockStatus(500);

        const error = await settle({ query: 'a'.repeat(1001) });

        expect(error).toMatchObject({ data: { reason: 'upstream_unavailable' } });
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      it('keeps a 503 on an over-long typed query as retried upstream_unavailable', async () => {
        mockStatus(503);

        const error = await settle({ entityType: 'authors', query: 'a'.repeat(1001) });

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unavailable', statusCode: 503 },
        });
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      it('sends an over-long query upstream unchanged and returns what OpenAlex answers', async () => {
        // No local bound: a letter-free typed query and any cross-entity query over 1,000 code
        // points return 200 upstream today, and must keep doing so.
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(new Response(JSON.stringify({ results: [] }), { status: 200 })),
        );
        const service = await getService();
        const digits = '1'.repeat(1001);

        const typed = await service.autocomplete(
          { entityType: 'authors', query: digits },
          createMockContext(),
        );
        expect(typed.results).toEqual([]);
        expect(lastFetchUrl().searchParams.get('q')).toBe(digits);

        const crossEntity = await service.autocomplete(
          { query: 'a'.repeat(5000) },
          createMockContext(),
        );
        expect(crossEntity.results).toEqual([]);
        expect(lastFetchUrl().searchParams.get('q')).toHaveLength(5000);
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      });

      it('carries query_too_long and its recovery on both tool surfaces', async () => {
        mockStatus(500);
        await getService();
        const { resolveNameTool } = await import(
          '@/mcp-server/tools/definitions/resolve-name.tool.js'
        );

        const result = await runToolContract(resolveNameTool, {
          entity_type: 'authors',
          query: 'a'.repeat(1001),
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: {
              reason: 'query_too_long',
              retryable: false,
              recovery: { hint: expect.stringMatching(/shorten/i) },
            },
          },
        });
        const text = (result.content ?? [])
          .map((block) => ('text' in block ? block.text : ''))
          .join('\n');
        expect(text).toMatch(/Recovery: .*shorten/i);
        expect(text).toContain('query_too_long');
        expect(text).toContain('not retryable');
        expect(text).not.toMatch(/wait and retry/i);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  // --- Error handling ---

  describe('error handling', () => {
    it('surfaces OpenAlex 400 messages as invalid params without retrying', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'Invalid query parameters error.',
            message:
              'abstract is not a valid select field. Valid fields for select are: id, doi, title, abstract_inverted_index.',
          }),
          { status: 400, statusText: 'Bad Request' },
        ),
      );

      const service = await getService();

      await expect(
        service.search({ entityType: 'works' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message:
          'abstract is not a valid select field. Valid fields for select are: id, doi, title, abstract_inverted_index.',
        data: { reason: 'upstream_invalid_params' },
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    /**
     * OpenAlex answers a semantic search whose query-embedding call failed for any reason but a
     * timeout with HTTP 400 `Failed to embed query: <requests exception>` — and with HTTP 400
     * `Semantic search is not configured` when its embedder is unset. Neither is the caller's
     * mistake, and the exception text names the embedding service's host. Both are relabelled
     * an outage under a message of the server's own; every outage of a semantic request carries
     * the retry-or-keyword hint. Bodies follow ourresearch/openalex-elastic-api@0cba1f8
     * `core/semantic_search.py` and `app.py`. (gh #96)
     */
    describe('semantic embedding failures (gh #96)', () => {
      const EMBED_429 =
        'Failed to embed query: 429 Client Error: Too Many Requests for url: https://embed.example.com/ai-gateway/mlflow/v1/embeddings';
      const EMBED_CONNECTION =
        "Failed to embed query: HTTPSConnectionPool(host='embed.example.com', port=443): Max retries exceeded with url: /ai-gateway/mlflow/v1/embeddings (Caused by NewConnectionError('<urllib3.connection.HTTPSConnection object at 0x7f>: Failed to establish a new connection: [Errno 111] Connection refused'))";
      const BUSY =
        'Semantic search is busy (the query embedding timed out). Please retry in a minute.';

      /** Answer every request with `status` and an OpenAlex error envelope carrying `message`. */
      function answer(status: number, message: string, error = 'Invalid query parameters error.') {
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(jsonResponse({ error, message }, status)),
        );
      }

      async function search(searchMode: 'semantic' | 'keyword') {
        vi.useFakeTimers();
        const service = await getService();
        const outcome = service
          .search(
            { entityType: 'works', query: 'graph neural networks for molecules', searchMode },
            createMockContext(),
          )
          .then(
            () => {
              throw new Error('expected the search to fail');
            },
            (error: unknown) => error as McpErrorShape,
          );
        await vi.runAllTimersAsync();
        return outcome;
      }

      interface McpErrorShape {
        code: number;
        data: Record<string, unknown> & { recovery?: { hint?: string } };
        message: string;
      }

      it.each([
        ['an embedding-service 429', EMBED_429],
        ['an embedding-service connection failure', EMBED_CONNECTION],
        ['an unconfigured embedder', 'Semantic search is not configured'],
      ])('relabels %s at HTTP 400 as an outage with the semantic hint', async (_label, message) => {
        answer(400, message);
        const { SEMANTIC_UNAVAILABLE_HINT } = await import('@/services/openalex/request-errors.js');

        const error = await search('semantic');

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringMatching(
            /^OpenAlex could not embed the query for semantic search\. The failure is upstream; the request itself is valid\./,
          ),
          data: {
            reason: 'upstream_unavailable',
            recovery: { hint: SEMANTIC_UNAVAILABLE_HINT },
            upstreamMessage: message,
            upstreamError: 'Invalid query parameters error.',
            responseBody: JSON.stringify({ error: 'Invalid query parameters error.', message }),
          },
        });
        expect(error.message).not.toContain('embed.example.com');
        expect(error.message).not.toContain(message);
        // Retried like every other outage: three attempts, then the classified failure.
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      it('gives a semantic 503 the semantic hint and keeps its reason', async () => {
        answer(503, BUSY, 'Semantic search is busy');
        const { SEMANTIC_UNAVAILABLE_HINT } = await import('@/services/openalex/request-errors.js');

        const error = await search('semantic');

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unavailable', recovery: { hint: SEMANTIC_UNAVAILABLE_HINT } },
        });
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      it('leaves a keyword-mode 503 to the contract recovery', async () => {
        answer(503, 'Service Unavailable', 'Service Unavailable');

        const error = await search('keyword');

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unavailable' },
        });
        expect(error.data).not.toHaveProperty('recovery');
      });

      it.each([
        [
          'an unsupported semantic filter',
          'semantic',
          "Filter '_x' is not supported with semantic search. Supported filters: author.id, funders.id",
        ],
        [
          'a semantic search with no query',
          'semantic',
          'Search query is required for semantic search',
        ],
        [
          'two search methods at once',
          'semantic',
          'Cannot combine search.semantic with filter=title.search. Use only one search method per request.',
        ],
        ['a keyword-mode 400 with the embed wording', 'keyword', `${EMBED_429}`],
        ['the embed wording anywhere but the start', 'semantic', `Query rejected. ${EMBED_429}`],
      ] as const)('keeps %s an InvalidParams caller error', async (_label, searchMode, message) => {
        answer(400, message);

        const error = await search(searchMode);

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          message,
          data: { reason: 'upstream_invalid_params_other' },
        });
        expect(error.data).not.toHaveProperty('recovery');
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
    });

    // --- Invalid-params 400 reason branching (gh #43) ---

    describe('invalid-params 400 reason branching (gh #43)', () => {
      /** Mock a single non-retried 400 carrying the given upstream message. */
      function mock400(message: string): void {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ error: 'Invalid query parameters error.', message }), {
            status: 400,
            statusText: 'Bad Request',
          }),
        );
      }

      it('keeps upstream_invalid_params when a field name is rejected', async () => {
        mock400('bogus_field is not a valid field for group_by.');
        const service = await getService();
        await expect(
          service.search({ entityType: 'works' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_invalid_params' },
        });
      });

      it('maps a relevance-sort-without-search 400 to upstream_sort_requires_search', async () => {
        mock400(
          'Must include a search query (such as ?search=example or /filter=fulltext.search:example) in order to sort by relevance_score.',
        );
        const service = await getService();
        await expect(
          service.search({ entityType: 'works', sort: '-relevance_score' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_sort_requires_search' },
        });
      });

      it('maps an ungroupable group_by 400 to upstream_ungroupable_group_by', async () => {
        mock400('Cannot group by date, number, or search fields.');
        const service = await getService();
        await expect(
          service.analyze(
            { entityType: 'works', groupBy: 'publication_date' },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_ungroupable_group_by' },
        });
      });

      it('maps a by-name group_by refusal to upstream_ungroupable_group_by (gh #86)', async () => {
        // Verbatim upstream body for works group_by=display_name.
        mock400('Cannot group by display_name.');
        const service = await getService();
        await expect(
          service.analyze({ entityType: 'works', groupBy: 'display_name' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_ungroupable_group_by' },
        });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it('maps a non-ID filter value 400 to upstream_invalid_id_value (gh #49)', async () => {
        // Verbatim upstream body — OpenAlex splits the filter value on whitespace before
        // validating, so it names only the first token of the name that was passed.
        mock400("'Albert' is not a valid OpenAlex ID.");
        const service = await getService();
        await expect(
          service.search(
            { entityType: 'works', filters: { 'authorships.author.id': 'Albert Einstein' } },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_invalid_id_value' },
        });
      });

      it('resolves the resolve_name recovery hint for an invalid-ID-value 400', async () => {
        mock400("'Harvard' is not a valid OpenAlex ID.");
        const service = await getService();
        await expect(
          failThroughContract(
            [
              {
                reason: 'upstream_invalid_id_value',
                code: JsonRpcErrorCode.InvalidParams,
                when: 'an entity-ID filter received a name',
                recovery: 'DISTINCTIVE_ID_HINT call openalex_resolve_name to get the ID first.',
              },
            ],
            (ctx) =>
              service.search(
                { entityType: 'works', filters: { 'authorships.institutions.id': 'Harvard' } },
                ctx,
              ),
          ),
        ).resolves.toMatchObject({
          data: {
            reason: 'upstream_invalid_id_value',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_ID_HINT') },
          },
        });
      });

      it('keeps a plainly-malformed value in the neutral bucket, not the ID bucket', async () => {
        mock400('Value for param publication_year must be a number.');
        const service = await getService();
        await expect(
          service.search(
            { entityType: 'works', filters: { publication_year: 'notayear' } },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_invalid_params_other' },
        });
      });

      /**
       * The search-length ceiling is upstream's to move — OpenAlex's docs say 2,000 characters
       * with truncation while the proxy enforces a hard 400 at 1,500 — so the caller reads the
       * bound off the message rather than off a number pinned here. (gh #71)
       */
      it('maps a search-too-long 400 to query_too_long, quoting the upstream limit', async () => {
        // Verbatim upstream body for a 1,890-character `search.semantic` query.
        mock400(
          'Your search is too long (1890 characters; the limit is 1500). Very long pasted-text or Boolean searches are disproportionately expensive.',
        );
        const service = await getService();
        await expect(
          service.search(
            { entityType: 'works', query: 'a'.repeat(1890), searchMode: 'semantic' },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('the limit is 1500'),
          data: { reason: 'query_too_long' },
        });
      });

      it('classifies the bare "Search query too long" error field too', async () => {
        // Some 400 bodies carry only `error`, which is what `message ?? error` falls back to.
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ error: 'Search query too long' }), {
            status: 400,
            statusText: 'Bad Request',
          }),
        );
        const service = await getService();
        await expect(
          service.search(
            { entityType: 'works', query: 'a'.repeat(9000), searchMode: 'keyword' },
            createMockContext(),
          ),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'query_too_long' },
        });
      });

      it('resolves the query_too_long recovery hint from the caller contract', async () => {
        mock400('Your search is too long (1890 characters; the limit is 1500).');
        const service = await getService();
        await expect(
          failThroughContract(
            [
              {
                reason: 'query_too_long',
                code: JsonRpcErrorCode.InvalidParams,
                when: 'the search text exceeds the upstream limit',
                recovery: 'DISTINCTIVE_LENGTH_HINT shorten the query or split it into several.',
              },
            ],
            (ctx) => service.search({ entityType: 'works', query: 'a'.repeat(1890) }, ctx),
          ),
        ).resolves.toMatchObject({
          data: {
            reason: 'query_too_long',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_LENGTH_HINT') },
          },
        });
      });

      it('maps any other 400 to the neutral upstream_invalid_params_other', async () => {
        mock400('Invalid cursor value provided.');
        const service = await getService();
        await expect(
          service.search({ entityType: 'works', cursor: 'garbage' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'upstream_invalid_params_other' },
        });
      });

      it('resolves the picked reason recovery hint from the caller contract', async () => {
        mock400(
          'Must include a search query (such as ?search=example) in order to sort by relevance_score.',
        );
        const service = await getService();
        await expect(
          failThroughContract(
            [
              {
                reason: 'upstream_sort_requires_search',
                code: JsonRpcErrorCode.ValidationError,
                when: 'relevance sort requested without an active search',
                recovery: 'DISTINCTIVE_HINT add a query or choose another sort field.',
              },
            ],
            (ctx) => service.search({ entityType: 'works', sort: '-relevance_score' }, ctx),
          ),
        ).resolves.toMatchObject({
          data: {
            reason: 'upstream_sort_requires_search',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_HINT') },
          },
        });
      });
    });

    /**
     * OpenAlex refuses two wildcard mistakes with HTTP 400: a `*`/`?` in stemmed works search
     * (`query` under keyword mode, or a `.search` filter with a `.search.exact` form), and a `*`
     * with fewer than three characters before it. Each gets its own reason, keyed on the upstream
     * `message`, which stays the error message. Bodies are verbatim upstream responses
     * (2026-11-10). (gh #134)
     */
    describe('wildcard 400s (gh #134)', () => {
      const wildcardSearchMessage = (query: string) =>
        `Wildcards (* or ?) require exact (no-stem) search. The default search is stemmed, so the literal text before the wildcard is removed when the work is indexed and the search returns wrong results. Use the search.exact= parameter instead (or the default.search.exact filter), e.g. search.exact=${query}.`;
      const wildcardFilterMessage = (key: string, value: string) =>
        `Wildcards (* or ?) require the exact (no-stem) field. "${key}" is stemmed, so the literal text before the wildcard is removed when the work is indexed and the search returns wrong results. Use "${key}.exact" instead, e.g. ${key}.exact:${value}.`;
      const PREFIX_TOO_SHORT =
        'A * wildcard needs at least 3 leading characters: "A*". Add characters before the *, e.g. abc*.';

      function mock400(message: string): void {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          jsonResponse({ error: 'Invalid query parameters error.', message }, 400),
        );
      }

      /** The error a works search with `params` fails with. */
      async function searchError(
        params: Omit<import('@/services/openalex/types.js').SearchParams, 'entityType'>,
      ) {
        const service = await getService();
        return (await service.search({ entityType: 'works', ...params }, createMockContext()).then(
          () => {
            throw new Error('expected the search to fail');
          },
          (error: unknown) => error,
        )) as { code: number; message: string; data: Record<string, unknown> };
      }

      it.each([
        [
          'the search= wording',
          wildcardSearchMessage('karst AND microplastic*'),
          'upstream_wildcard_requires_exact',
          { query: 'karst AND microplastic*' },
        ],
        [
          'the filter wording',
          wildcardFilterMessage('title_and_abstract.search', 'karst AND microplastic*'),
          'upstream_wildcard_requires_exact',
          { filters: { 'title_and_abstract.search': 'karst AND microplastic*' } },
        ],
        [
          'a short wildcard prefix',
          PREFIX_TOO_SHORT,
          'upstream_wildcard_prefix_too_short',
          { query: 'A*' },
        ],
      ] as const)(
        'maps %s to its own reason, keeping the upstream message',
        async (_label, message, reason, params) => {
          mock400(message);

          const error = await searchError(params);

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.InvalidParams,
            message,
            data: {
              reason,
              upstreamMessage: message,
              upstreamError: 'Invalid query parameters error.',
            },
          });
          // No pre-flight and no retry: the one request was sent, and the 400 ended the call.
          expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        },
      );

      /**
       * The requires-exact message ends by quoting the caller's query, so caller text can carry
       * another 400's wording into it. The wildcard checks are anchored at the message start and
       * run first, so an unanchored probe later in the chain never sees that quote.
       */
      it.each([
        ['"Cannot group by"', 'cannot group by microplastic*'],
        ['"search too long"', 'search too long micro*'],
        ['"is not a valid OpenAlex ID"', "'x' is not a valid OpenAlex ID micro*"],
        ['"Must include a search query"', 'must include a search query micro*'],
      ])('keeps the wildcard reason when the quoted query holds %s', async (_label, query) => {
        mock400(wildcardSearchMessage(query));

        const error = await searchError({ query });

        expect(error.data.reason).toBe('upstream_wildcard_requires_exact');
      });

      it('keeps the wildcard reason when a long query truncates the body', async () => {
        const query = `${'microplastic '.repeat(60)}karst*`;
        mock400(wildcardSearchMessage(query));

        const error = await searchError({ query });

        expect(error.data.reason).toBe('upstream_wildcard_requires_exact');
        expect(error.message).toMatch(/^Wildcards \(\* or \?\) require exact \(no-stem\) search\./);
      });

      it('classifies the bare wildcard message on the error field too', async () => {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          jsonResponse({ error: PREFIX_TOO_SHORT }, 400),
        );

        const error = await searchError({ query: 'A*' });

        expect(error.data.reason).toBe('upstream_wildcard_prefix_too_short');
      });

      it.each([
        [
          'two search methods at once',
          'Cannot combine search.semantic with filter=title.search. Use only one search method per request.',
          'upstream_invalid_params_other',
        ],
        [
          'a rejected field',
          'x is not a valid field. Valid fields are underscore or hyphenated versions of: abstract.search, title.search.',
          'upstream_invalid_params',
        ],
        [
          'the wildcard wording anywhere but the start',
          `Query rejected. ${PREFIX_TOO_SHORT}`,
          'upstream_invalid_params_other',
        ],
        [
          'a wildcard message of another shape',
          'Wildcards are not supported on this field.',
          'upstream_invalid_params_other',
        ],
      ])('keeps %s on its previous reason', async (_label, message, reason) => {
        mock400(message);

        const error = await searchError({ query: 'graph networks' });

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          message,
          data: { reason },
        });
      });

      it.each([
        ['exact mode', { query: 'microplastic*', searchMode: 'exact' as const }, 'search.exact'],
        ['a keyword.search filter', { filters: { 'keyword.search': 'microplast*' } }, 'filter'],
      ])('sends a wildcard OpenAlex accepts unchanged under %s', async (_label, params, param) => {
        const service = await getService();

        await service.search({ entityType: 'works', ...params }, createMockContext());

        const sent = lastFetchUrl().searchParams.get(param);
        expect(sent).toMatch(/microplast(?:ic)?\*$/);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it('resolves each wildcard reason recovery from the caller contract', async () => {
        const service = await getService();
        const contract = [
          {
            reason: 'upstream_wildcard_requires_exact',
            code: JsonRpcErrorCode.InvalidParams,
            when: 'a wildcard in stemmed works search',
            recovery: 'DISTINCTIVE_EXACT_HINT rerun with search_mode "exact".',
          },
          {
            reason: 'upstream_wildcard_prefix_too_short',
            code: JsonRpcErrorCode.InvalidParams,
            when: 'a wildcard with fewer than three leading characters',
            recovery: 'DISTINCTIVE_PREFIX_HINT put three characters before the wildcard.',
          },
        ] as const;

        mock400(wildcardSearchMessage('microplastic*'));
        const exact = await failThroughContract(contract, (ctx) =>
          service.search({ entityType: 'works', query: 'microplastic*' }, ctx),
        );
        mock400(PREFIX_TOO_SHORT);
        const prefix = await failThroughContract(contract, (ctx) =>
          service.search({ entityType: 'works', query: 'A*' }, ctx),
        );

        expect(exact.data).toMatchObject({
          reason: 'upstream_wildcard_requires_exact',
          recovery: { hint: contract[0].recovery },
        });
        expect(prefix.data).toMatchObject({
          reason: 'upstream_wildcard_prefix_too_short',
          recovery: { hint: contract[1].recovery },
        });
      });
    });

    /**
     * Two group_by rejections arrive without "Cannot group by": the concept keys on authors
     * come back as an invalid-ID 400 naming a concept ID the caller never sent, and
     * `referenced_works` as "Group by … is not supported at this time." An invalid-ID 400 whose
     * quoted value sits in the request's `filter` stays an invalid-ID failure — upstream
     * validates the filter before group_by. Bodies are verbatim upstream responses. These run
     * through the real `fetchWithTimeout` → classification path. (gh #87)
     */
    describe('group_by rejections outside "Cannot group by" (gh #87)', () => {
      function mock400(message: string): void {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ error: 'Invalid query parameters error.', message }), {
            status: 400,
            statusText: 'Bad Request',
          }),
        );
      }

      async function analyzeReason(params: {
        entityType: 'authors' | 'works';
        groupBy: string;
        filters?: Record<string, string>;
      }): Promise<unknown> {
        const service = await getService();
        const error = await service.analyze(params, createMockContext()).then(
          () => {
            throw new Error('expected analyze to reject');
          },
          (e: unknown) => e as { code: number; data: { reason?: unknown } },
        );
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        return error.data.reason;
      }

      function toolText(result: { content?: { type: string; text?: string }[] }): string {
        return (result.content ?? []).map((block) => block.text ?? '').join('\n');
      }

      it.each([
        [
          'a name in an ID filter',
          'works',
          'publication_year',
          { 'authorships.author.id': 'Albert Einstein' },
          "'Albert' is not a valid OpenAlex ID.",
        ],
        [
          'a URL-form ID filter with a non-ID tail',
          'works',
          'publication_year',
          { 'authorships.author.id': 'https://openalex.org/Zzz' },
          "'Zzz' is not a valid OpenAlex ID.",
        ],
        [
          'a bad ID filter beside an ungroupable concept group_by',
          'authors',
          'x_concepts.id',
          { 'last_known_institutions.id': 'harvard' },
          "'harvard' is not a valid OpenAlex ID.",
        ],
      ] as const)(
        'keeps an invalid-ID 400 on %s as upstream_invalid_id_value',
        async (_label, entityType, groupBy, filters, message) => {
          mock400(message);
          await expect(analyzeReason({ entityType, groupBy, filters })).resolves.toBe(
            'upstream_invalid_id_value',
          );
        },
      );

      it('keeps "Cannot group by" on a filtered request as upstream_ungroupable_group_by', async () => {
        mock400('Cannot group by display_name.');
        await expect(
          analyzeReason({
            entityType: 'works',
            groupBy: 'display_name',
            filters: { publication_year: '2024' },
          }),
        ).resolves.toBe('upstream_ungroupable_group_by');
      });

      it('keeps a filtered invalid-ID 400 on upstream_invalid_id_value on both tool surfaces', async () => {
        mock400("'Albert' is not a valid OpenAlex ID.");
        await getService();
        const { analyzeTrendsTool } = await import(
          '@/mcp-server/tools/definitions/analyze-trends.tool.js'
        );

        const result = await runToolContract(analyzeTrendsTool, {
          entity_type: 'works',
          group_by: 'publication_year',
          filters: { 'authorships.author.id': 'Albert Einstein' },
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: {
              reason: 'upstream_invalid_id_value',
              recovery: { hint: expect.stringMatching(/openalex_resolve_name/) },
            },
          },
        });
        const text = toolText(result);
        expect(text).toMatch(/Recovery: .*openalex_resolve_name/);
        expect(text).toContain('upstream_invalid_id_value');
      });

      it.each([
        ['concepts.id', "'41008148' is not a valid OpenAlex ID."],
        ['concept.id', "'41008148' is not a valid OpenAlex ID."],
        ['x_concepts.id', "'41008148' is not a valid OpenAlex ID."],
      ])(
        'maps an unfiltered authors group_by=%s invalid-ID 400 to upstream_ungroupable_group_by',
        async (groupBy, message) => {
          mock400(message);
          await expect(analyzeReason({ entityType: 'authors', groupBy })).resolves.toBe(
            'upstream_ungroupable_group_by',
          );
        },
      );

      it('maps a concept group_by invalid-ID 400 whose value is not in the filter to upstream_ungroupable_group_by', async () => {
        // Upstream names a concept ID from its own aggregation, never one the filter carried.
        mock400("'71924100' is not a valid OpenAlex ID.");
        await expect(
          analyzeReason({
            entityType: 'authors',
            groupBy: 'concepts.id',
            filters: { works_count: '>100' },
          }),
        ).resolves.toBe('upstream_ungroupable_group_by');
      });

      it('maps "Group by … is not supported at this time" to upstream_ungroupable_group_by', async () => {
        mock400('Group by referenced_works is not supported at this time.');
        await expect(
          analyzeReason({ entityType: 'works', groupBy: 'referenced_works' }),
        ).resolves.toBe('upstream_ungroupable_group_by');
      });

      it.each([
        [
          'authors grouped by concepts.id',
          { entity_type: 'authors', group_by: 'concepts.id', per_page: 3 },
          "'41008148' is not a valid OpenAlex ID.",
        ],
        [
          'works grouped by referenced_works',
          { entity_type: 'works', group_by: 'referenced_works' },
          'Group by referenced_works is not supported at this time.',
        ],
      ] as const)(
        'carries upstream_ungroupable_group_by on both tool surfaces for %s',
        async (_label, input, message) => {
          mock400(message);
          await getService();
          const { analyzeTrendsTool } = await import(
            '@/mcp-server/tools/definitions/analyze-trends.tool.js'
          );

          const result = await runToolContract(analyzeTrendsTool, input);

          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.InvalidParams,
              message,
              data: {
                reason: 'upstream_ungroupable_group_by',
                recovery: {
                  hint: expect.stringMatching(
                    /openalex_describe_fields\(entity_type, "group_by"\)/,
                  ),
                },
              },
            },
          });
          const text = toolText(result);
          expect(text).toContain(message);
          expect(text).toMatch(/Recovery: .*openalex_describe_fields/);
          expect(text).toContain('upstream_ungroupable_group_by');
          expect(text).not.toMatch(/openalex_resolve_name/);
        },
      );
    });

    it('surfaces OpenAlex 422 responses as validation errors', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ message: 'Filter value out of range.' }), {
          status: 422,
          statusText: 'Unprocessable Entity',
        }),
      );

      const service = await getService();

      await expect(
        service.search({ entityType: 'works' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: 'Filter value out of range.',
        data: { reason: 'upstream_validation_failed' },
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('maps 429 responses to rateLimited and retries them', async () => {
      vi.useFakeTimers();
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response('Rate limited', { status: 429, statusText: 'Too Many Requests' }),
      );
      const service = await getService();
      const promise = service.search({ entityType: 'works' }, createMockContext());
      const rejection = expect(promise).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        message: expect.stringMatching(/Status: 429/),
        data: { reason: 'rate_limited' },
      });

      await vi.runAllTimersAsync();

      await rejection;
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    // --- 429 budget-vs-throttle branching (gh #54) ---

    describe('429 reason branching (gh #54)', () => {
      /** The refusal a spent keyed budget gets, sent with `Retry-After: 39436`. */
      const KEYED_BUDGET_BODY = {
        error: 'Rate limit exceeded',
        message:
          'Insufficient budget. This request costs $0.001 but you only have $0 remaining. Resets at 21:31 UTC. Need more? Add funds at https://openalex.org/pricing',
        reason: 'daily_budget',
        retryAfter: 39436,
        costUsd: 0.001,
        dailyRemainingUsd: 0,
        prepaidRemainingUsd: 0,
        creditsRequired: 10,
        creditsRemaining: 0,
        onetimeCreditsRemaining: 0,
      };

      /** The refusal a request with no key gets: over 500 bytes, so its middle is cut before it is read. */
      const KEYLESS_BUDGET_BODY = {
        ...KEYED_BUDGET_BODY,
        message:
          'Insufficient budget. This request has no API key, so it counts against the free daily budget shared by everyone on your network\'s IP address, and that budget is used up ($0 remaining; resets at 16:18 UTC). Use your own key instead: add ?api_key=YOUR_KEY to the URL, or send it as an "Authorization: Bearer YOUR_KEY" header. Keys are free and have their own budget: https://help.openalex.org/api/authentication/',
      };

      /** Mock a 429 carrying the given upstream body, with its `Retry-After` header when named. */
      function mock429(body: string, retryAfterSeconds?: number): void {
        const headers =
          retryAfterSeconds === undefined ? {} : { 'Retry-After': String(retryAfterSeconds) };
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(
            new Response(body, { status: 429, statusText: 'Too Many Requests', headers }),
          ),
        );
      }

      it('maps a budget-exhausted 429 to upstream_budget_exhausted and fails fast', async () => {
        mock429(JSON.stringify(KEYED_BUDGET_BODY));
        const service = await getService();

        await expect(
          service.search({ entityType: 'works' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'upstream_budget_exhausted', retryable: false },
        });
        // `retryable: false` opts the error out of withRetry's transient set — a budget wall
        // fails identically on every attempt, so burning the full budget buys nothing.
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['insufficient budget', 'Insufficient budget for this request.'],
        ['remaining budget', 'Daily budget exceeded — $0 remaining until the reset.'],
      ])('recognizes the budget shape from its %s wording', async (_label, message) => {
        mock429(JSON.stringify({ message }));
        const service = await getService();
        await expect(
          service.search({ entityType: 'works' }, createMockContext()),
        ).rejects.toMatchObject({ data: { reason: 'upstream_budget_exhausted' } });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      /**
       * Each budget refusal OpenAlex publishes, with the `Retry-After` it sends beside it. The
       * shared ones carry no `reason`, and the keyless one is cut before it is read. (gh #190)
       */
      it.each<[label: string, body: Record<string, unknown>]>([
        ['a keyed budget', KEYED_BUDGET_BODY],
        ['a keyless budget', KEYLESS_BUDGET_BODY],
        [
          'a refusal reworded without the word',
          { ...KEYED_BUDGET_BODY, message: 'You have used all of today’s allowance.' },
        ],
        [
          'a budget shared by a mailto address',
          {
            error: 'Rate limit exceeded',
            message:
              'Insufficient budget. This request has no API key, and keyless requests naming this mailto address, from every network that sends it, have used its free daily budget ($1.00, the same as a free key; resets at 16:18 UTC).',
            retryAfter: 39436,
          },
        ],
        [
          'a budget shared by a group of free keys',
          {
            error: 'Rate limit exceeded',
            message:
              'Insufficient budget. This key is one of several free accounts used by one client, so they share one free daily budget, and it is used up (resets at 16:18 UTC).',
          },
        ],
      ])('fails %s once, with the seconds until it refills', async (_label, body) => {
        mock429(JSON.stringify(body), 39436);
        const service = await getService();
        await expect(
          service.search({ entityType: 'works' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'upstream_budget_exhausted', retryable: false, retryAfter: 39436 },
        });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it('leaves a burst-throttle 429 on the retryable rate_limited reason', async () => {
        vi.useFakeTimers();
        mock429(
          JSON.stringify({
            message:
              'Anonymous search is temporarily rate-limited due to heavy load. Try again shortly or use a free API key.',
          }),
        );
        const service = await getService();
        const promise = service.search({ entityType: 'works' }, createMockContext());
        const rejection = expect(promise).rejects.toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'rate_limited' },
        });

        await vi.runAllTimersAsync();

        await rejection;
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      /**
       * The budget that ran out is the one this server spends — its keyed budget when
       * OPENALEX_API_KEY is set. Setting a key helps only a keyless server, so only that throw
       * carries the key advice; the contract's own recovery has to hold either way. (gh #90)
       */
      describe.each<[name: string, run: () => ReturnType<typeof runToolContract>]>([
        [
          'openalex_search_entities',
          async () => {
            const { searchEntitiesTool } = await import(
              '@/mcp-server/tools/definitions/search-entities.tool.js'
            );
            return runToolContract(searchEntitiesTool, { entity_type: 'works', query: 'climate' });
          },
        ],
        [
          'openalex_resolve_name',
          async () => {
            const { resolveNameTool } = await import(
              '@/mcp-server/tools/definitions/resolve-name.tool.js'
            );
            return runToolContract(resolveNameTool, { query: 'climate' });
          },
        ],
        [
          'openalex_analyze_trends',
          async () => {
            const { analyzeTrendsTool } = await import(
              '@/mcp-server/tools/definitions/analyze-trends.tool.js'
            );
            return runToolContract(analyzeTrendsTool, {
              entity_type: 'works',
              group_by: 'publication_year',
            });
          },
        ],
        [
          'openalex_get_citation_graph',
          async () => {
            const { getCitationGraphTool } = await import(
              '@/mcp-server/tools/definitions/citation-graph.tool.js'
            );
            return runToolContract(getCitationGraphTool, {
              seed_id: 'W2741809807',
              direction: 'cites',
            });
          },
        ],
      ])('budget recovery on %s (gh #90)', (_name, run) => {
        /** Run the tool against a budget 429 and return the wire hint and the rendered text. */
        async function budgetFailure(apiKey: string): Promise<{ hint: string; text: string }> {
          mockConfig.apiKey = apiKey;
          mock429(JSON.stringify(apiKey === '' ? KEYLESS_BUDGET_BODY : KEYED_BUDGET_BODY), 39436);
          await getService();

          const result = await run();

          expect(result.isError).toBe(true);
          expect(globalThis.fetch).toHaveBeenCalledTimes(1);
          const { error } = result.structuredContent as { error: ErrorEnvelope };
          expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
          expect(error.data).toMatchObject({
            reason: 'upstream_budget_exhausted',
            retryable: false,
            retryAfter: 39436,
          });
          const text = (result.content ?? [])
            .map((block) => ('text' in block ? block.text : ''))
            .join('\n');
          expect(text).toContain('retry after 39436 s');
          const { hint } = error.data.recovery as { hint: string };
          expect(hint).toContain(
            "refills once a day at a fixed time, and the error's retryAfter is the seconds until then",
          );
          expect(hint).not.toMatch(/midnight|\baccount\b/i);
          return { hint, text };
        }

        it('says only what holds with a key when one is configured', async () => {
          const { hint, text } = await budgetFailure('test-key');
          expect(hint).not.toMatch(/OPENALEX_API_KEY|openalex\.org\/settings/);
          expect(text).toContain(`Recovery: ${hint}`);
        });

        it('adds the free-key advice when no key is configured', async () => {
          const { hint, text } = await budgetFailure('');
          // The service's own throw-site hint, not the contract's fill.
          const { BUDGET_EXHAUSTED_KEYLESS_HINT } = await import(
            '@/services/openalex/request-errors.js'
          );
          expect(hint).toBe(BUDGET_EXHAUSTED_KEYLESS_HINT);
          expect(hint).toContain('OPENALEX_API_KEY');
          expect(hint).toContain('https://openalex.org/settings/api');
          expect(text).toContain(`Recovery: ${hint}`);
        });
      });
    });

    // --- A filter or sort OpenAlex serves only on a paid plan (gh #114, gh #168) ---

    /**
     * OpenAlex refuses a filter on `created_date`, `updated_date`, or a `from_`/`to_` form of
     * either, and a sort by `created_date` or `updated_date`, with `{"error":"Plan upgrade
     * required", …}` — HTTP 403 since November 2026, 429 before. No wait clears a plan gate, so it
     * fails on its one request under a reason and message of its own whichever status carries it;
     * every other 429 keeps the rate-limit handling and every other 403 stays
     * `upstream_forbidden`. `CREATED_BODY` and `SORT_BODY` are verbatim live captures (2026-12-14),
     * and `planBody` and `sortBody` rebuild their shapes for the other clauses OpenAlex refused.
     */
    describe('plan-gated filters and sorts (gh #114, gh #168)', () => {
      const CREATED_BODY =
        '{"error":"Plan upgrade required","message":"The \\"from_created_date:2026-10-01\\" filter is part of daily sync, which comes with the Member+ and Partner plans. See https://help.openalex.org/access/sync/ for details."}';
      const CREATED_MESSAGE =
        "The `from_created_date` filter needs a paid OpenAlex plan, which this server's OpenAlex access does not include.";
      const SORT_BODY =
        '{"error":"Plan upgrade required","message":"Sorting by \\"updated_date:desc\\" is part of daily sync, which comes with the Member+ and Partner plans. See https://help.openalex.org/access/sync/ for details."}';
      const SORT_MESSAGE =
        "Sorting by `updated_date` needs a paid OpenAlex plan, which this server's OpenAlex access does not include.";
      const UNNAMED_MESSAGE =
        "A filter or sort in this request needs a paid OpenAlex plan, which this server's OpenAlex access does not include.";

      /** The upstream body for a plan-gated filter `clause`, as OpenAlex words it. */
      function planBody(clause: string): string {
        return JSON.stringify({
          error: 'Plan upgrade required',
          message: `The "${clause}" filter is part of daily sync, which comes with the Member+ and Partner plans. See https://help.openalex.org/access/sync/ for details.`,
        });
      }

      /** The upstream body for a plan-gated sort `clause`, as OpenAlex words it. */
      function sortBody(clause: string): string {
        return JSON.stringify({
          error: 'Plan upgrade required',
          message: `Sorting by "${clause}" is part of daily sync, which comes with the Member+ and Partner plans. See https://help.openalex.org/access/sync/ for details.`,
        });
      }

      function refusal(status: number, body: string): Response {
        return new Response(body, { status });
      }

      interface Failure {
        code: number;
        data: Record<string, unknown>;
        message: string;
      }

      /** Run a works search under fake timers, so a retried failure settles without real waits. */
      async function failSearch(params: {
        filters?: Record<string, string>;
        sort?: string;
      }): Promise<Failure> {
        vi.useFakeTimers();
        const service = await getService();
        const outcome = service
          .search({ entityType: 'works', ...params }, createMockContext())
          .then(
            () => {
              throw new Error('expected the search to fail');
            },
            (error: unknown) => error as Failure,
          );
        await vi.runAllTimersAsync();
        return outcome;
      }

      /**
       * The body decides, so each case runs on the status OpenAlex sends and the one it used to.
       */
      describe.each([403, 429])('on HTTP %i', (status) => {
        it('fails on its one request under its own reason and message, keeping the body', async () => {
          routeFetch({ '/works': () => refusal(status, CREATED_BODY) });

          const error = await failSearch({ filters: { from_created_date: '2026-10-01' } });

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.Forbidden,
            message: CREATED_MESSAGE,
            data: {
              reason: 'upstream_plan_required',
              retryable: false,
              statusCode: status,
              upstreamError: 'Plan upgrade required',
              upstreamMessage: JSON.parse(CREATED_BODY).message,
              responseBody: CREATED_BODY,
            },
          });
          expect(error.data).not.toHaveProperty('retryAttempts');
          expect(globalThis.fetch).toHaveBeenCalledTimes(1);
          expect(lastFetchUrl().searchParams.get('filter')).toBe('from_created_date:2026-10-01');
        });

        it.each([
          ['from_created_date', 'from_created_date:2026-10-01T00:00:00+00:00'],
          ['to_created_date', 'to_created_date:2026-10-01'],
          ['from_updated_date', 'from_updated_date:2026-10-01T00:00:00+00:00'],
          ['to_updated_date', 'to_updated_date:2026-10-01'],
          ['created_date', 'created_date:2026-10-01'],
          ['updated_date', 'updated_date:2026-10-01'],
          ['from-created-date', 'from-created-date:2026-10-01'],
        ])('names %s, the filter the upstream message refused', async (key, clause) => {
          routeFetch({ '/works': () => refusal(status, planBody(clause)) });

          const error = await failSearch({ filters: { [key]: clause.slice(key.length + 1) } });

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.Forbidden,
            message: CREATED_MESSAGE.replace('from_created_date', key),
            data: { reason: 'upstream_plan_required', retryable: false },
          });
          expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        });

        it.each([
          ['-updated_date', 'updated_date:desc', 'updated_date:desc', 'updated_date'],
          ['created_date', 'created_date', 'created_date', 'created_date'],
          [
            '-cited_by_count,created_date',
            'cited_by_count:desc,created_date',
            'created_date',
            'created_date',
          ],
          ['-updated-date', 'updated-date:desc', 'updated-date:desc', 'updated-date'],
        ])(
          'names the sort refused for sort: "%s", not a filter',
          async (sort, sent, clause, field) => {
            routeFetch({ '/works': () => refusal(status, sortBody(clause)) });

            const error = await failSearch({ sort });

            expect(lastFetchUrl().searchParams.get('sort')).toBe(sent);
            expect(error).toMatchObject({
              code: JsonRpcErrorCode.Forbidden,
              message: SORT_MESSAGE.replace('updated_date', field),
              data: { reason: 'upstream_plan_required', retryable: false, statusCode: status },
            });
            expect(error.message).not.toMatch(/filter/i);
            expect(globalThis.fetch).toHaveBeenCalledTimes(1);
          },
        );

        it.each([
          ['no message', JSON.stringify({ error: 'Plan upgrade required' })],
          [
            'a message in another shape',
            JSON.stringify({
              error: 'Plan upgrade required',
              message: 'Daily sync comes with the Member+ and Partner plans.',
            }),
          ],
          ['a filter whose name is not a field name', planBody('x\n# Forged heading:2026-10-01')],
          ['a filter whose name holds a backtick', planBody('a`b:2026-10-01')],
          ['a sort whose name is not a field name', sortBody('x\n# Forged heading:desc')],
        ])('names neither a filter nor a sort on %s', async (_label, body) => {
          routeFetch({ '/works': () => refusal(status, body) });

          const error = await failSearch({ filters: { from_created_date: '2026-10-01' } });

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.Forbidden,
            message: UNNAMED_MESSAGE,
            data: { reason: 'upstream_plan_required', retryable: false, responseBody: body },
          });
          expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        });

        it('still classifies a body cut to the capture limit, and names its filter', async () => {
          const value = Array.from(
            { length: 60 },
            (_, i) => `2026-10-${String(i).padStart(2, '0')}`,
          ).join('|');
          const body = planBody(`from_created_date:${value}`);
          routeFetch({ '/works': () => refusal(status, body) });

          const error = await failSearch({ filters: { from_created_date: value } });

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.Forbidden,
            message: CREATED_MESSAGE,
            data: { reason: 'upstream_plan_required', upstreamError: 'Plan upgrade required' },
          });
          // The framework keeps the head and tail of an over-limit body; the cut is what reaches
          // us.
          expect(error.data.responseBody).toMatch(/^\{"error":"Plan upgrade required".*elided\]…/s);
          expect(body.length).toBeGreaterThan(String(error.data.responseBody).length);
          expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        });
      });

      /** The other 403 bodies OpenAlex's API proxy sends, and one that only mentions a plan. */
      it.each([
        [
          'a key that is not activated',
          { error: 'Forbidden', code: 'key_not_activated', message: 'Activate this API key.' },
        ],
        ['a blocked client', { error: 'Forbidden', message: 'Access denied.' }],
        [
          'a refusal whose message mentions a plan',
          { error: 'Forbidden', message: 'Plan upgrade required for this endpoint.' },
        ],
      ])('keeps a 403 for %s on upstream_forbidden', async (_label, body) => {
        routeFetch({ '/works': () => refusal(403, JSON.stringify(body)) });

        const error = await failSearch({ filters: { from_created_date: '2026-10-01' } });

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.Forbidden,
          message: body.message,
          data: { reason: 'upstream_forbidden', upstreamError: 'Forbidden' },
        });
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['a plain-text throttle', 'Rate limited'],
        [
          'a burst throttle',
          JSON.stringify({
            error: 'Rate limit exceeded',
            message: 'Anonymous search is temporarily rate-limited due to heavy load.',
          }),
        ],
        [
          'a throttle whose message mentions a plan',
          JSON.stringify({
            error: 'Rate limit exceeded',
            message: 'Plan upgrade required for a higher per-second rate limit.',
          }),
        ],
      ])('keeps %s on the retried rate_limited reason', async (_label, body) => {
        routeFetch({ '/works': () => refusal(429, body) });

        const error = await failSearch({ filters: { from_created_date: '2026-10-01' } });

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'rate_limited', retryAttempts: 3, responseBody: body },
        });
        expect(error.data).not.toHaveProperty('retryable');
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      /** The caller input a case has OpenAlex refuse. */
      type GatedInput = { filters: Record<string, string> } | { sort: string };

      /**
       * A loaded tool: its declared contract, and the call that runs a refused input through it.
       */
      interface LoadedTool {
        call: (gated: GatedInput) => ReturnType<typeof runToolContract>;
        errors: readonly ErrorContract[] | undefined;
      }

      const FILTER_CASES: [string, number, GatedInput, string, string][] = [
        [
          'filter',
          403,
          { filters: { from_created_date: '2026-10-01' } },
          CREATED_BODY,
          CREATED_MESSAGE,
        ],
        [
          'filter',
          429,
          { filters: { from_created_date: '2026-10-01' } },
          CREATED_BODY,
          CREATED_MESSAGE,
        ],
      ];
      const SORT_CASES: typeof FILTER_CASES = [
        ['sort', 403, { sort: '-updated_date' }, SORT_BODY, SORT_MESSAGE],
        ['sort', 429, { sort: '-updated_date' }, SORT_BODY, SORT_MESSAGE],
      ];

      /**
       * Every tool that sends `filters` or `sort` fails the same way, with its own contract's
       * recovery on both surfaces. Each case answers the gated request with the refusal and any
       * request before it (the citation graph's seed lookup) as OpenAlex does. The tool module
       * loads before fake timers start, so a retry's backoff would run instead of stalling.
       */
      describe.each<
        [
          name: string,
          gatedPath: string,
          routes: Record<string, (url: URL) => Response>,
          cases: typeof FILTER_CASES,
          load: () => Promise<LoadedTool>,
        ]
      >([
        [
          'openalex_search_entities',
          '/works',
          {},
          [...FILTER_CASES, ...SORT_CASES],
          async () => {
            const { searchEntitiesTool } = await import(
              '@/mcp-server/tools/definitions/search-entities.tool.js'
            );
            return {
              errors: searchEntitiesTool.errors,
              call: (gated) =>
                runToolContract(searchEntitiesTool, { entity_type: 'works', ...gated }),
            };
          },
        ],
        [
          'openalex_analyze_trends',
          '/works',
          {},
          FILTER_CASES,
          async () => {
            const { analyzeTrendsTool } = await import(
              '@/mcp-server/tools/definitions/analyze-trends.tool.js'
            );
            return {
              errors: analyzeTrendsTool.errors,
              call: (gated) =>
                runToolContract(analyzeTrendsTool, {
                  entity_type: 'works',
                  group_by: 'type',
                  ...gated,
                }),
            };
          },
        ],
        [
          'openalex_resolve_name',
          '/autocomplete/works',
          {},
          FILTER_CASES,
          async () => {
            const { resolveNameTool } = await import(
              '@/mcp-server/tools/definitions/resolve-name.tool.js'
            );
            return {
              errors: resolveNameTool.errors,
              call: (gated) =>
                runToolContract(resolveNameTool, {
                  query: 'cancer',
                  entity_type: 'works',
                  ...gated,
                }),
            };
          },
        ],
        [
          'openalex_get_citation_graph',
          '/works',
          { '/works/W2741809807': () => jsonResponse({ id: 'https://openalex.org/W2741809807' }) },
          [...FILTER_CASES, ...SORT_CASES],
          async () => {
            const { getCitationGraphTool } = await import(
              '@/mcp-server/tools/definitions/citation-graph.tool.js'
            );
            return {
              errors: getCitationGraphTool.errors,
              call: (gated) =>
                runToolContract(getCitationGraphTool, {
                  seed_id: 'W2741809807',
                  direction: 'cites',
                  ...gated,
                }),
            };
          },
        ],
      ])('on %s', (_name, gatedPath, routes, cases, load) => {
        it('declares the refusal under the inputs the tool has, with what to use instead', async () => {
          const { errors } = await load();
          const entry = errors?.find((e) => e.reason === 'upstream_plan_required');
          const takesSort = cases.some(([input]) => input === 'sort');

          expect(entry).toMatchObject({ code: JsonRpcErrorCode.Forbidden, retryable: false });
          expect(entry?.when).toContain('HTTP 403');
          expect(entry?.when).not.toContain('429');
          for (const text of [entry?.when, entry?.recovery]) {
            expect(text).toMatch(/filter/i);
            expect(/\bsort/i.test(text ?? '')).toBe(takesSort);
          }
          // OpenAlex names only the first gated clause, so the recovery lists every field to drop:
          // a caller who sent `from_created_date` and `to_updated_date` is refused once, not twice.
          expect(entry?.recovery).toContain(
            'Drop every filter on created_date, updated_date, or a from_/to_ form of either',
          );
        });

        it.each(cases)(
          'fails a gated %s on one HTTP %i with the contract recovery on both surfaces',
          async (_input, status, gated, body, message) => {
            routeFetch({ ...routes, [gatedPath]: () => refusal(status, body) });
            await getService();
            const { errors, call } = await load();

            vi.useFakeTimers();
            const pending = call(gated);
            await vi.runAllTimersAsync();
            const result = await pending;

            const gatedCalls = vi
              .mocked(globalThis.fetch)
              .mock.calls.filter(([input]) => new URL(String(input)).pathname === gatedPath);
            expect(gatedCalls).toHaveLength(1);
            expect(globalThis.fetch).toHaveBeenCalledTimes(Object.keys(routes).length + 1);

            const recovery = errors?.find((e) => e.reason === 'upstream_plan_required')?.recovery;
            expect(recovery).toMatch(/publication_date/);
            expect(result.isError).toBe(true);
            const { error } = result.structuredContent as { error: ErrorEnvelope };
            expect(error).toMatchObject({
              code: JsonRpcErrorCode.Forbidden,
              message,
              data: {
                reason: 'upstream_plan_required',
                retryable: false,
                recovery: { hint: recovery },
                upstreamError: 'Plan upgrade required',
                upstreamMessage: JSON.parse(body).message,
              },
            });
            // The raw body stays on the server; its two fields above are what the client receives.
            expect(error.data).not.toHaveProperty('body');
            expect(error.data).not.toHaveProperty('responseBody');

            // The text a client reads, through a CommonMark parse.
            const text = renderedText(
              (result.content ?? []).map((block) => ('text' in block ? block.text : '')).join('\n'),
            );
            expect(text).toContain(`Error: ${message}`);
            expect(text).toContain(`Recovery: ${recovery}`);
            expect(text).toContain('(reason upstream_plan_required · not retryable)');
            expect(text).not.toMatch(/Wait several seconds|failed after/);
          },
        );
      });
    });

    // --- Statusless fetch failures: timeout, network, unparseable body (gh #53) ---

    describe('statusless fetch failures (gh #53)', () => {
      /** Contract covering both transient reasons, so the recovery hint is resolvable. */
      const TRANSIENT_CONTRACT: readonly ErrorContract[] = [
        {
          reason: 'upstream_timeout',
          code: JsonRpcErrorCode.Timeout,
          when: 'OpenAlex did not respond within the request deadline',
          retryable: true,
          recovery: 'DISTINCTIVE_TIMEOUT_HINT retry after a short delay.',
        },
        {
          reason: 'upstream_unavailable',
          code: JsonRpcErrorCode.ServiceUnavailable,
          when: 'OpenAlex is unavailable',
          retryable: true,
          recovery: 'DISTINCTIVE_UNAVAILABLE_HINT wait and retry.',
        },
      ];

      it('classifies a client-side request timeout as upstream_timeout with its recovery hint', async () => {
        vi.useFakeTimers();
        // Never settles on its own — only the composed abort signal ends it, which is what
        // the framework's REQUEST_TIMEOUT_MS deadline fires.
        vi.mocked(globalThis.fetch).mockImplementation(
          (_input, init) =>
            new Promise((_resolve, reject) => {
              const signal = (init as RequestInit | undefined)?.signal;
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        );

        const service = await getService();
        const promise = failThroughContract(TRANSIENT_CONTRACT, (ctx) =>
          service.search({ entityType: 'works' }, ctx),
        );
        const rejection = expect(promise).resolves.toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: {
            reason: 'upstream_timeout',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_TIMEOUT_HINT') },
          },
        });

        await vi.runAllTimersAsync();

        await rejection;
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      it('states the timeout in OpenAlex terms rather than fetch plumbing', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation(
          (_input, init) =>
            new Promise((_resolve, reject) => {
              const signal = (init as RequestInit | undefined)?.signal;
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        );

        const service = await getService();
        const promise = service.search({ entityType: 'works' }, createMockContext());
        const rejection = expect(promise).rejects.toMatchObject({
          message: expect.stringContaining('OpenAlex did not respond within 10s for /works'),
        });

        await vi.runAllTimersAsync();

        await rejection;
      });

      it('classifies a network failure as upstream_unavailable with its recovery hint', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.reject(new TypeError('fetch failed')),
        );

        const service = await getService();
        const promise = failThroughContract(TRANSIENT_CONTRACT, (ctx) =>
          service.search({ entityType: 'works' }, ctx),
        );
        const rejection = expect(promise).resolves.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining('Could not reach the OpenAlex API for /works'),
          data: {
            reason: 'upstream_unavailable',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_UNAVAILABLE_HINT') },
          },
        });

        await vi.runAllTimersAsync();

        await rejection;
        expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      });

      it('attaches the recovery hint to an HTML-instead-of-JSON response', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(
            new Response('<html><body>503</body></html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            }),
          ),
        );

        const service = await getService();
        const promise = failThroughContract(TRANSIENT_CONTRACT, (ctx) =>
          service.search({ entityType: 'works' }, ctx),
        );
        const rejection = expect(promise).resolves.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining('returned HTML instead of JSON'),
          data: {
            reason: 'upstream_unavailable',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_UNAVAILABLE_HINT') },
          },
        });

        await vi.runAllTimersAsync();

        await rejection;
      });

      it('attaches the recovery hint to a truncated-JSON response', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(
            new Response('{"meta":', {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          ),
        );

        const service = await getService();
        const promise = failThroughContract(TRANSIENT_CONTRACT, (ctx) =>
          service.search({ entityType: 'works' }, ctx),
        );
        const rejection = expect(promise).resolves.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining('returned invalid JSON'),
          data: {
            reason: 'upstream_unavailable',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_UNAVAILABLE_HINT') },
          },
        });

        await vi.runAllTimersAsync();

        await rejection;
      });

      it('attaches the recovery hint to an empty response body', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.resolve(new Response('   ', { status: 200 })),
        );

        const service = await getService();
        const promise = failThroughContract(TRANSIENT_CONTRACT, (ctx) =>
          service.search({ entityType: 'works' }, ctx),
        );
        const rejection = expect(promise).resolves.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining('returned an empty response'),
          data: {
            reason: 'upstream_unavailable',
            recovery: { hint: expect.stringContaining('DISTINCTIVE_UNAVAILABLE_HINT') },
          },
        });

        await vi.runAllTimersAsync();

        await rejection;
      });

      it('keeps the credential out of a network-failure message', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation(() =>
          Promise.reject(new TypeError('fetch failed')),
        );

        const service = await getService();
        const promise = service.search({ entityType: 'works' }, createMockContext());
        const rejection = expect(promise).rejects.toMatchObject({
          message: expect.not.stringMatching(/api_key|mailto|test-key/),
        });

        await vi.runAllTimersAsync();

        await rejection;
      });
    });

    it('maps 404 responses to notFound without retrying', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ message: 'No entity found for W404.' }), {
          status: 404,
          statusText: 'Not Found',
        }),
      );

      const service = await getService();

      await expect(
        service.search({ entityType: 'works', id: 'W404' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: 'No entity found for W404.',
        data: { reason: 'entity_not_found' },
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    /**
     * OpenAlex indexes PMCIDs, so a `pmcid:` lookup that 404s is an ordinary miss — a PMCID
     * OpenAlex does not hold — and carries the calling tool's generic not-found recovery, as
     * every other identifier's 404 does.
     */
    describe('PMCID 404 recovery (gh #67)', () => {
      /** Contract with a distinctive generic recovery, so any substitution is unmistakable. */
      const notFoundContract = [
        {
          reason: 'entity_not_found',
          code: JsonRpcErrorCode.NotFound,
          when: 'lookup by id matched no OpenAlex entity',
          recovery: 'GENERIC_NOT_FOUND_HINT verify the ID format or resolve the name first.',
        },
      ] as const;

      function mock404(): void {
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ error: 'Not found.' }), {
            status: 404,
            statusText: 'Not Found',
          }),
        );
      }

      it.each([
        ['a bare PMCID', 'PMC3084216'],
        ['a PMC URL', 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3084216/'],
        ['a legacy PMC URL', 'https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084216/'],
        ['an uppercase-scheme PMCID', 'PMCID:PMC3084216'],
      ])('gives %s the generic not-found recovery', async (_label, id) => {
        mock404();
        const service = await getService();

        await expect(
          failThroughContract(notFoundContract, (ctx) =>
            service.search({ entityType: 'works', id }, ctx),
          ),
        ).resolves.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'entity_not_found',
            path: '/works/pmcid:PMC3084216',
            recovery: {
              hint: 'GENERIC_NOT_FOUND_HINT verify the ID format or resolve the name first.',
            },
          },
        });
      });

      it.each([
        ['a DOI', '10.1371/journal.pone.0000217', '/works/doi:10.1371/journal.pone.0000217'],
        ['a native work ID', 'W99999999999', '/works/W99999999999'],
        ['a PMID', 'PMID:21491125', '/works/pmid:21491125'],
      ])('keeps the generic recovery for %s', async (_label, id, path) => {
        mock404();
        const service = await getService();

        await expect(
          failThroughContract(notFoundContract, (ctx) =>
            service.search({ entityType: 'works', id }, ctx),
          ),
        ).resolves.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'entity_not_found',
            path,
            recovery: { hint: expect.stringContaining('GENERIC_NOT_FOUND_HINT') },
          },
        });
      });
    });

    it('maps other 4xx responses to invalidRequest without retrying', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ message: 'This endpoint does not take that method.' }), {
          status: 405,
          statusText: 'Method Not Allowed',
        }),
      );

      const service = await getService();

      await expect(
        service.search({ entityType: 'works' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidRequest,
        message: 'This endpoint does not take that method.',
        data: { reason: 'upstream_invalid_request' },
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('sends a group_by OpenAlex stopped as too slow once, and tells the caller to narrow it', async () => {
      const message = 'Your query took longer than 9 seconds and was stopped before completing.';
      vi.mocked(globalThis.fetch).mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ error: 'Gateway timeout', message, reason: 'query_timeout' }),
            { status: 504, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );

      const service = await getService();
      await expect(
        service.analyze(
          { entityType: 'works', groupBy: 'authorships.institutions.continent' },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message,
        data: { reason: 'upstream_timeout', retryable: false },
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    /**
     * A gateway 504 carries an HTML page, not OpenAlex's JSON `message`, so the error text is the
     * framework's `Fetch failed for <url>`, its URL already reduced to the origin and `/…`.
     */
    it('names an upstream 504 by its redacted URL, the elided path readable', async () => {
      vi.useFakeTimers();
      vi.mocked(globalThis.fetch).mockImplementation(() =>
        Promise.resolve(
          new Response('<html><body>504 Gateway Time-out</body></html>', {
            status: 504,
            statusText: 'Gateway Timeout',
            headers: { 'Content-Type': 'text/html' },
          }),
        ),
      );

      const service = await getService();
      const promise = service.search({ entityType: 'works', id: 'W1' }, createMockContext());
      const rejection = expect(promise).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message:
          'Fetch failed for https://api.openalex.org/…. Status: 504 (failed after 3 attempts)',
        data: { reason: 'upstream_timeout', path: '/works/W1' },
      });

      await vi.runAllTimersAsync();

      await rejection;
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    /**
     * `fetchWithTimeout` follows redirects itself (up to 127 hops), so a merged record's 301
     * resolves to the record it points at. A chain it refuses — past the hop limit
     * (`too_many_redirects`) or to a `Location` that is not http(s) (`invalid_url`) — arrives as a
     * statusless `ValidationError` carrying the framework's hint "Request the final URL directly
     * …", which no caller of this server can act on. Both are faults in OpenAlex's answer, so they
     * fail as `upstream_unavailable`, the reason every upstream-calling tool declares, never
     * retried: a loop repeats on every attempt, each up to 128 requests.
     */
    describe('upstream redirects', () => {
      function redirectTo(location: string): Response {
        return new Response(null, { status: 301, headers: { Location: location } });
      }

      const REDIRECT_HINT =
        'The same request fails the same way until OpenAlex fixes its redirect. Reach the entity another way: look it up by another of its identifiers (DOI, ORCID, ROR, PMID), or find it with a search.';

      /** A contract whose generic outage recovery and `retryable` a redirect failure must not take. */
      const UNAVAILABLE_CONTRACT: readonly ErrorContract[] = [
        {
          reason: 'upstream_unavailable',
          code: JsonRpcErrorCode.ServiceUnavailable,
          when: 'OpenAlex is unavailable',
          retryable: true,
          recovery: 'DISTINCTIVE_UNAVAILABLE_HINT wait and retry.',
        },
      ];

      it.each([
        [
          'a redirect loop',
          (url: URL) => redirectTo(url.href),
          'OpenAlex redirected /works/W1 in a loop, so the request never reached a response.',
          128,
        ],
        [
          'a redirect to a non-HTTP location',
          () => redirectTo('ftp://api.openalex.org/works/W2'),
          'OpenAlex redirected /works/W1 to a location that is not an http(s) URL, so the request never reached a response.',
          1,
        ],
      ])(
        'reports %s as a non-retryable upstream_unavailable with a recovery the caller can follow',
        async (_label, route, message, calls) => {
          routeFetch({ '/works/W1': route });
          const service = await getService();

          const error = await failThroughContract(UNAVAILABLE_CONTRACT, (ctx) =>
            service.search({ entityType: 'works', id: 'W1' }, ctx),
          );

          expect(error).toMatchObject({
            code: JsonRpcErrorCode.ServiceUnavailable,
            message,
            data: {
              reason: 'upstream_unavailable',
              retryable: false,
              path: '/works/W1',
              recovery: { hint: REDIRECT_HINT },
            },
          });
          expect(JSON.stringify(error)).not.toMatch(
            /Request the final URL|DISTINCTIVE_UNAVAILABLE_HINT|too_many_redirects|invalid_url|api_key|mailto|test-key/,
          );
          expect(globalThis.fetch).toHaveBeenCalledTimes(calls);
        },
      );

      it.each([
        [
          'openalex_search_entities',
          async () => {
            const { searchEntitiesTool } = await import(
              '@/mcp-server/tools/definitions/search-entities.tool.js'
            );
            return runToolContract(searchEntitiesTool, { entity_type: 'works', id: 'W1' });
          },
        ],
        [
          'openalex_get_citation_graph',
          async () => {
            const { getCitationGraphTool } = await import(
              '@/mcp-server/tools/definitions/citation-graph.tool.js'
            );
            return runToolContract(getCitationGraphTool, { seed_id: 'W1', direction: 'cites' });
          },
        ],
      ])('gives a redirect loop on %s its recovery on both surfaces', async (_name, call) => {
        routeFetch({ '/works/W1': (url) => redirectTo(url.href) });
        await getService();

        const result = await call();

        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: ErrorEnvelope }).error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_unavailable',
            retryable: false,
            recovery: { hint: REDIRECT_HINT },
          },
        });
        const text = renderedText(
          (result.content ?? []).map((block) => ('text' in block ? block.text : '')).join('\n'),
        );
        expect(text).toContain(
          'Error: OpenAlex redirected /works/W1 in a loop, so the request never reached a response.',
        );
        expect(text).toContain(`Recovery: ${REDIRECT_HINT}`);
        expect(text).toContain('(reason upstream_unavailable · not retryable');
        expect(text).not.toMatch(/Request the final URL|Wait and retry/);
        expect(globalThis.fetch).toHaveBeenCalledTimes(128);
      });

      it('follows a 301 to the record it points at', async () => {
        routeFetch({
          '/works/W1': () => redirectTo('/works/W2'),
          '/works/W2': () => jsonResponse({ id: 'https://openalex.org/W2', display_name: 'Two' }),
        });

        const service = await getService();
        const result = await service.search({ entityType: 'works', id: 'W1' }, createMockContext());

        expect(result.results).toEqual([
          expect.objectContaining({ id: 'https://openalex.org/W2', display_name: 'Two' }),
        ]);
        const paths = vi
          .mocked(globalThis.fetch)
          .mock.calls.map(([input]) => new URL(String(input)).pathname);
        expect(paths).toEqual(['/works/W1', '/works/W2']);
      });

      it('fails a redirect loop once, without retrying it', async () => {
        routeFetch({ '/works/W1': (url) => redirectTo(url.href) });

        const service = await getService();

        await expect(
          service.search({ entityType: 'works', id: 'W1' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.not.stringMatching(/api_key|mailto|test-key/),
          data: { reason: 'upstream_unavailable', retryable: false },
        });
        // One chain: the first request plus 127 followed hops, never a second attempt.
        expect(globalThis.fetch).toHaveBeenCalledTimes(128);
      });

      it('fails a redirect to a non-HTTP location on its first hop, without retrying it', async () => {
        routeFetch({ '/works/W1': () => redirectTo('ftp://api.openalex.org/works/W2') });

        const service = await getService();

        await expect(
          service.search({ entityType: 'works', id: 'W1' }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.not.stringMatching(/api_key|mailto|test-key/),
          data: { reason: 'upstream_unavailable', retryable: false },
        });
        // The refused target is never requested.
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
    });

    it('sends the configured credential as api_key, not mailto', async () => {
      const service = await getService();
      await service.search({ entityType: 'works' }, createMockContext());
      const url = lastFetchUrl();
      expect(url.searchParams.get('api_key')).toBe('test-key');
      expect(url.searchParams.has('mailto')).toBe(false);
    });

    it('forwards OPENALEX_MAILTO as mailto= alongside api_key', async () => {
      mockConfig.mailto = 'ops@example.org';
      const service = await getService();
      await service.search({ entityType: 'works' }, createMockContext());
      const url = lastFetchUrl();
      expect(url.searchParams.get('api_key')).toBe('test-key');
      expect(url.searchParams.get('mailto')).toBe('ops@example.org');
    });

    it('retries malformed JSON responses before failing', async () => {
      vi.useFakeTimers();
      vi.mocked(globalThis.fetch).mockImplementation(() =>
        Promise.resolve(
          new Response('{"meta":', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );

      const service = await getService();
      const promise = service.search({ entityType: 'works' }, createMockContext());
      const rejection = expect(promise).rejects.toThrow(/returned invalid JSON/);

      await vi.runAllTimersAsync();

      await rejection;
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    it('classifies HTML success responses as transient upstream failures', async () => {
      vi.useFakeTimers();
      vi.mocked(globalThis.fetch).mockImplementation(() =>
        Promise.resolve(
          new Response('<html><body>Rate limited</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
        ),
      );

      const service = await getService();
      const promise = service.search({ entityType: 'works' }, createMockContext());
      const rejection = expect(promise).rejects.toThrow(/returned HTML instead of JSON/);

      await vi.runAllTimersAsync();

      await rejection;
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    it('strips the api_key credential from the message when upstream body is not JSON (400)', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response('Bad Request', { status: 400, statusText: 'Bad Request' }),
      );

      const service = await getService();

      await expect(
        service.search(
          { entityType: 'works', id: 'W1', select: ['this_field_does_not_exist'] },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'upstream_invalid_params_other' },
        message: expect.not.stringMatching(/api_key|mailto|test-key/),
      });
    });

    it('strips the api_key credential from the message when 404 body is not JSON', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response('Not Found', { status: 404, statusText: 'Not Found' }),
      );

      const service = await getService();

      await expect(
        service.search({ entityType: 'works', id: 'W99999999999' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'entity_not_found' },
        message: expect.not.stringMatching(/api_key|mailto|test-key/),
      });
    });

    it('falls back to upstream `error` when `message` is missing', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(JSON.stringify({ error: 'Invalid query parameters error.' }), {
          status: 400,
          statusText: 'Bad Request',
        }),
      );

      const service = await getService();

      await expect(
        service.search({ entityType: 'works' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message: 'Invalid query parameters error.',
      });
    });

    /**
     * Framework caps error responseBody at 500 bytes. OpenAlex 400 bodies that enumerate
     * valid fields routinely exceed that, so strict JSON.parse fails on the truncated
     * tail and historically dropped the useful prefix on the floor (#19). Regex fallback
     * recovers the surviving message even when the closing quote is past the cap.
     */
    it('extracts upstream message from a body truncated mid-string (gh #19)', async () => {
      const longMessage =
        'totally_made_up_field is not a valid select field. Valid fields for select are: ' +
        'id, doi, title, display_name, relevance_score, publication_year, publication_date, ' +
        'ids, language, primary_location, sources, type, type_crossref, indexed_in, open_access, ' +
        'authorships, institution_assertions, institutions, countries_distinct_count, ' +
        'institutions_distinct_count, corresponding_author_ids, corresponding_institution_ids, ' +
        'apc_list, apc_paid, fwci, is_authors_truncated, has_fulltext, fulltext_origin, ' +
        'cited_by_count, citation_normalized_percentile, cited_by_percentile_year, biblio, ' +
        'is_retracted, is_paratext, is_xpac, primary_topic, topics, keywords, concepts, mesh.';
      const fullBody = JSON.stringify({
        error: 'Invalid query parameters error.',
        message: longMessage,
      });
      // Verifies the fixture actually exercises the truncation path the fix targets.
      expect(fullBody.length).toBeGreaterThan(500);

      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(fullBody, { status: 400, statusText: 'Bad Request' }),
      );

      const service = await getService();

      await expect(
        service.search(
          { entityType: 'works', select: ['totally_made_up_field'] },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'upstream_invalid_params' },
        message: expect.stringContaining('totally_made_up_field is not a valid select field'),
      });
    });

    it('strips the truncated "Valid fields are" list and appends catalog-backed suggestions', async () => {
      const longMessage =
        'nonexistent_filter is not a valid field. Valid fields are underscore or hyphenated versions of: ' +
        'abstract.search, abstract.search.exact, apc_list.currency, apc_list.provenance, apc_list.value, ' +
        'apc_list.value_usd, apc_paid.currency, apc_paid.provenance, apc_paid.value, apc_paid.value_usd, ' +
        'author.id, author.orcid, authors_count, authorships.affiliations.institution_ids, ' +
        'authorships.author.id, authorships.author.orcid, authorships.count, ' +
        'best_oa_location.is_oa, best_oa_location.license, best_oa_location.source.id, ' +
        'best_oa_location.source.issn, best_oa_location.source.publisher_lineage, best_oa_location.version, ' +
        'biblio.first_page, biblio.issue, biblio.last_page, biblio.volume, cited_by_count, cites, ' +
        'concepts.id, concepts.wikidata, corresponding_author_ids, corresponding_institution_ids';
      const fullBody = JSON.stringify({
        error: 'Invalid query parameters error.',
        message: longMessage,
      });
      expect(fullBody.length).toBeGreaterThan(500);

      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(fullBody, { status: 400, statusText: 'Bad Request' }),
      );
      const service = await getService();

      const err = (await service
        .search({ entityType: 'works', filters: { nonexistent_filter: 'x' } }, createMockContext())
        .catch((e) => e)) as { code: unknown; message: string; data: Record<string, unknown> };

      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      // Catalog-backed suggestions replace the truncated valid-fields list. The two are
      // mutually exclusive — the message reads cleanly with no leftover strip-note.
      expect(err.message).toMatch(
        /^nonexistent_filter is not a valid field\. Did you mean: .+\? Browse all with openalex_describe_fields/,
      );
      expect(err.message).not.toContain('list of valid fields omitted');
      expect(err.data).toMatchObject({
        reason: 'upstream_invalid_params',
        upstreamMessage: expect.stringContaining('Valid fields are'),
      });
    });

    it('suggests the server-derived author_list for a near-miss works select field (gh #102)', async () => {
      const longMessage = `author_names is not a valid select field. Valid fields: ${'apc_list, '.repeat(60)}id`;
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({ error: 'Invalid query parameters error.', message: longMessage }),
          {
            status: 400,
          },
        ),
      );
      const service = await getService();

      const err = (await service
        .search({ entityType: 'works', select: ['author_names'] }, createMockContext())
        .catch((e) => e)) as { message: string };

      expect(err.message).toMatch(
        /^author_names is not a valid select field\. Did you mean: author_list,/,
      );
    });

    /**
     * Suggestions rank against the entity type the request path reads: the first segment of
     * `/<entity_type>` and `/<entity_type>/<id>`, and the segment after `/autocomplete/` on a typed
     * autocomplete — cross-entity `/autocomplete` takes no filters. Each body is cut at the
     * framework's 500-byte capture, the only case that replaces the upstream list. (gh #139)
     */
    describe('field suggestions per request path (gh #139)', () => {
      /** A truncated invalid-field 400 naming `field`, worded as OpenAlex words it. */
      function mockTruncatedRejection(field: string, context: 'filter' | 'select' = 'filter') {
        const lead =
          context === 'select'
            ? `${field} is not a valid select field. Valid fields for select are: `
            : `${field} is not a valid field. Valid fields are underscore or hyphenated versions of: `;
        const message = `${lead}${'abstract.search, '.repeat(40)}x_concepts.id`;
        vi.mocked(globalThis.fetch).mockResolvedValue(
          jsonResponse({ error: 'Invalid query parameters error.', message }, 400),
        );
      }

      /** The names a "Did you mean" line suggests, or undefined when the message has none. */
      const suggestionsIn = (message: string) =>
        /Did you mean: (.+)\? Browse all with openalex_describe_fields/
          .exec(message)?.[1]
          ?.split(', ');

      async function failure(call: Promise<unknown>) {
        return (await call.then(
          () => {
            throw new Error('expected the call to fail');
          },
          (error: unknown) => error,
        )) as { message: string; data: Record<string, unknown> };
      }

      it('ranks a rejected autocomplete filter key against the type after /autocomplete/', async () => {
        mockTruncatedRejection('institutions.id');
        const service = await getService();

        const error = await failure(
          service.autocomplete(
            {
              entityType: 'authors',
              query: 'Hinton',
              filters: { 'institutions.id': 'I185261750' },
            },
            createMockContext(),
          ),
        );

        expect(lastFetchUrl().pathname).toBe('/autocomplete/authors');
        expect(error.message).toMatch(
          /^institutions\.id is not a valid field\. Did you mean: last_known_institutions\.id, .+\? Browse all with openalex_describe_fields/,
        );
        expect(error.message).not.toContain('list of valid fields omitted');
        expect(error.data).toMatchObject({
          reason: 'upstream_invalid_params',
          upstreamMessage: expect.stringContaining('Valid fields are underscore'),
        });
      });

      it.each([
        'works',
        'authors',
        'sources',
        'institutions',
        'topics',
        'keywords',
        'publishers',
        'funders',
      ] as const satisfies readonly AutocompleteEntityType[])(
        'draws suggestions from the %s filter fields on its typed autocomplete',
        async (entityType) => {
          const { default: generated } = await import('@/services/openalex/field-catalog.json');
          mockTruncatedRejection('display_nam');
          const service = await getService();

          const error = await failure(
            service.autocomplete(
              { entityType, query: 'x', filters: { display_nam: 'x' } },
              createMockContext(),
            ),
          );

          const suggestions = suggestionsIn(error.message);
          expect(suggestions, error.message).toContain('display_name');
          for (const field of suggestions ?? []) {
            expect(generated[entityType].filter).toContain(field);
          }
        },
      );

      it('ranks a by-ID select rejection against the type before the ID', async () => {
        mockTruncatedRejection('author_names', 'select');
        const service = await getService();

        const error = await failure(
          service.search(
            { entityType: 'works', id: 'W2741809807', select: ['author_names'] },
            createMockContext(),
          ),
        );

        expect(lastFetchUrl().pathname).toBe('/works/W2741809807');
        expect(suggestionsIn(error.message)?.[0]).toBe('author_list');
      });

      it('ranks a rejected list filter key against its own entity type', async () => {
        mockTruncatedRejection('institutions.id');
        const service = await getService();

        const error = await failure(
          service.search(
            { entityType: 'authors', filters: { 'institutions.id': 'I185261750' } },
            createMockContext(),
          ),
        );

        expect(lastFetchUrl().pathname).toBe('/authors');
        expect(suggestionsIn(error.message)?.[0]).toBe('last_known_institutions.id');
      });
    });

    /**
     * OpenAlex words a rejected group_by key exactly as it does a rejected filter key ("x is not
     * a valid field."), so the request's own `group_by` decides which pool ranks it: a rejected
     * group_by key never gets a suggestion a group_by retry would fail on. Raw dates and range
     * modifiers are filter fields, not groupable ones. Bodies are cut at the 500-byte capture.
     */
    describe('suggestions for a rejected group_by key', () => {
      function mockTruncatedRejection(field: string) {
        const message = `${field} is not a valid field. Valid fields are underscore or hyphenated versions of: ${'abstract.search, '.repeat(40)}x_concepts.id`;
        vi.mocked(globalThis.fetch).mockResolvedValue(
          jsonResponse({ error: 'Invalid query parameters error.', message }, 400),
        );
      }

      const suggestionsIn = (message: string) =>
        /Did you mean: (.+)\? Browse all with openalex_describe_fields/
          .exec(message)?.[1]
          ?.split(', ');

      async function analyzeMessage(params: {
        groupBy: string;
        filters?: Record<string, string>;
        includeUnknown?: boolean;
      }) {
        const service = await getService();
        const error = (await service
          .analyze({ entityType: 'works', ...params }, createMockContext())
          .then(
            () => {
              throw new Error('expected analyze to fail');
            },
            (e: unknown) => e,
          )) as { message: string; data: { reason?: unknown } };
        expect(error.data.reason).toBe('upstream_invalid_params');
        return error.message;
      }

      it.each([
        ['as sent', { groupBy: 'publication_dat' }],
        ['with the :include_unknown suffix', { groupBy: 'publication_dat:include_unknown' }],
        ['under include_unknown', { groupBy: 'publication_dat', includeUnknown: true }],
      ])(
        'ranks the rejected group_by key against groupable fields only, %s',
        async (_label, params) => {
          mockTruncatedRejection('publication_dat');

          const suggestions = suggestionsIn(await analyzeMessage(params));

          expect(suggestions?.[0]).toBe('publication_year');
          for (const ungroupable of [
            'publication_date',
            'from_publication_date',
            'to_publication_date',
          ]) {
            expect(suggestions).not.toContain(ungroupable);
          }
        },
      );

      /**
       * A multi-field group_by is matched field by field: the whole comma-joined string never
       * equals the one field OpenAlex names, so a typo in one field of several was ranked against
       * filter fields and suggested a raw date a group_by retry fails on.
       */
      it.each([
        ['the second field of two', { groupBy: 'type,publication_dat' }],
        [
          'the suffixed first field of three',
          { groupBy: 'publication_dat:include_unknown,type,oa_status' },
        ],
        ['under include_unknown', { groupBy: 'type,publication_dat', includeUnknown: true }],
        ['written after a comma and a space', { groupBy: 'type, publication_dat' }],
      ])(
        'ranks a rejected key in a multi-field group_by against groupable fields only, %s',
        async (_label, params) => {
          mockTruncatedRejection('publication_dat');

          const suggestions = suggestionsIn(await analyzeMessage(params));

          expect(suggestions?.[0]).toBe('publication_year');
          expect(suggestions).not.toContain('publication_date');
        },
      );

      it('ranks a rejected filter key on a group_by request against every filter field', async () => {
        mockTruncatedRejection('publication_dat');

        const suggestions = suggestionsIn(
          await analyzeMessage({
            groupBy: 'publication_year',
            filters: { publication_dat: '2020' },
          }),
        );

        expect(suggestions?.[0]).toBe('publication_date');
      });
    });

    it('marks a syntactically valid head-tail elision as truncated', async () => {
      const longMessage =
        'This combination of fields is not allowed. Valid fields are: ' +
        'publication_year, cited_by_count, '.repeat(40);
      const fullBody = JSON.stringify({
        error: 'Invalid query parameters error.',
        message: longMessage,
      });
      expect(fullBody.length).toBeGreaterThan(500);

      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(fullBody, { status: 400, statusText: 'Bad Request' }),
      );
      const service = await getService();

      await expect(
        service.search({ entityType: 'works' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message:
          'This combination of fields is not allowed. (list of valid fields omitted — was truncated upstream; see OpenAlex docs)',
        data: { reason: 'upstream_invalid_params_other' },
      });
    });

    it('still surfaces the full message when body fits within the truncation cap', async () => {
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'Invalid query parameters error.',
            message: 'short error message.',
          }),
          { status: 400, statusText: 'Bad Request' },
        ),
      );

      const service = await getService();

      await expect(
        service.search({ entityType: 'works' }, createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message: 'short error message.',
      });
    });

    it('stops retrying when ctx.signal aborts during backoff', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const ctx = createMockContext({ signal: controller.signal });
      vi.mocked(globalThis.fetch).mockResolvedValue(
        new Response('Rate limited', { status: 429, statusText: 'Too Many Requests' }),
      );

      const service = await getService();
      const promise = service.search({ entityType: 'works' }, ctx);
      const rejection = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.advanceTimersByTimeAsync(0);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      controller.abort(new DOMException('Cancelled', 'AbortError'));

      await rejection;
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * A works `id` read as an arXiv ID is looked up by the DOI arXiv registers for it, then by its
   * arXiv landing page when no work carries that DOI, then refetched by ID. Every case runs the
   * real service against a routed `fetch`. (gh #137)
   */
  describe('arXiv identifiers (gh #137)', () => {
    const DOI_PATH = '/works/doi:10.48550/arXiv.1706.03762';
    const ATTENTION = { id: 'https://openalex.org/W2626778328', display_name: 'Attention' };
    const LANDING_FILTER =
      'locations.landing_page_url:http://arxiv.org/abs/2608.25542|https://arxiv.org/abs/2608.25542';
    const ARXIV_SOURCE = { id: 'https://openalex.org/S4306400194', display_name: 'arXiv' };
    const DEEP_BLUE = { id: 'https://openalex.org/S4306400393', display_name: 'Deep Blue' };

    /** A landing-page list row whose matching location is served by `source`. */
    function landingRow(id: string, source: unknown, url = 'https://arxiv.org/abs/2608.25542') {
      return {
        id: `https://openalex.org/${id}`,
        locations: [
          { landing_page_url: 'https://doi.org/10.1/other', source: DEEP_BLUE },
          { landing_page_url: url, source },
        ],
      };
    }

    function listOf(...rows: unknown[]): Response {
      return new Response(JSON.stringify({ meta: { count: rows.length }, results: rows }), {
        status: 200,
        headers: budgetHeaders({ cost: 0.0001, remaining: 0.5, reset: 100 }),
      });
    }

    function work(id: string): Response {
      return new Response(JSON.stringify({ id: `https://openalex.org/${id}`, display_name: id }), {
        status: 200,
        headers: budgetHeaders({ cost: 0, remaining: 0.5, reset: 99 }),
      });
    }

    /** A fetch that never settles on its own — only an abort of its signal ends it. */
    function hang(init: RequestInit | undefined): Promise<Response> {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }

    /** Every request sent, as `<path>` or `<path>?filter=…&select=…` for a list request. */
    function requests(): string[] {
      return vi.mocked(globalThis.fetch).mock.calls.map(([input]) => {
        const url = new URL(String(input));
        const filter = url.searchParams.get('filter');
        return filter === null
          ? url.pathname
          : `${url.pathname}?filter=${filter}&select=${url.searchParams.get('select')}`;
      });
    }

    /** The 404 answer for the 2608.25542 DOI, the landing-page list, and the refetch. */
    function landingRoutes(
      list: () => Response,
      refetch: () => Response = () => work('W7204606861'),
    ) {
      routeFetch({
        '/works/doi:10.48550/arXiv.2608.25542': html404,
        '/works': list,
        '/works/W7204606861': refetch,
      });
    }

    /** The error a `search()` by `id` rejects with. */
    async function failure(id = '2608.25542', ctx = createMockContext()) {
      const service = await getService();
      return service.search({ entityType: 'works', id }, ctx).then(
        () => {
          throw new Error('expected the lookup to fail');
        },
        (error: unknown) =>
          error as { code: number; message: string; data: Record<string, unknown> },
      );
    }

    describe('the identifier forms', () => {
      it.each([
        ['1706.03762'],
        ['arXiv:1706.03762'],
        ['ARXIV:1706.03762'],
        ['http://arxiv.org/abs/1706.03762'],
        ['https://www.arxiv.org/abs/1706.03762'],
        ['https://export.arxiv.org/abs/1706.03762'],
        ['arxiv.org/abs/1706.03762'],
        ['https://arxiv.org/pdf/1706.03762'],
        ['https://arxiv.org/pdf/1706.03762.pdf'],
        ['https://arxiv.org/abs/1706.03762/'],
        ['https://arxiv.org/abs/1706.03762?context=cs#top'],
        ['10.48550/arXiv.1706.03762'],
        ['10.48550/ARXIV.1706.03762'],
        ['https://doi.org/10.48550/arXiv.1706.03762'],
      ])('looks %s up by its arXiv DOI alone, unbilled', async (id) => {
        routeFetch({ [DOI_PATH]: () => work('W2626778328') });
        const service = await getService();
        const ctx = createMockContext();

        const result = await service.search({ entityType: 'works', id }, ctx);

        expect(requests()).toEqual([DOI_PATH]);
        expect(result.results).toEqual([
          { id: 'https://openalex.org/W2626778328', display_name: 'W2626778328' },
        ]);
        expect(result.arxiv).toEqual({ arxivId: '1706.03762', via: 'doi' });
        expect(getEnrichment(ctx).budget).toMatchObject({ costUsd: 0 });
      });

      it.each([
        ['1706.03762v5'],
        ['https://arxiv.org/abs/1706.03762v5'],
        ['https://arxiv.org/pdf/1706.03762v5'],
        ['https://arxiv.org/pdf/1706.03762v5.pdf'],
        ['10.48550/arXiv.1706.03762v5'],
      ])('drops the version %s names and reports it', async (id) => {
        routeFetch({ [DOI_PATH]: () => jsonResponse(ATTENTION) });
        const service = await getService();

        const result = await service.search({ entityType: 'works', id }, createMockContext());

        expect(requests()).toEqual([DOI_PATH]);
        expect(result.arxiv).toEqual({ arxivId: '1706.03762', droppedVersion: 'v5', via: 'doi' });
      });

      it.each([
        ['hep-th/9901001', '/works/doi:10.48550/arXiv.hep-th/9901001'],
        ['HEP-TH/9901001', '/works/doi:10.48550/arXiv.hep-th/9901001'],
        ['arXiv:hep-th/9901001', '/works/doi:10.48550/arXiv.hep-th/9901001'],
        ['https://arxiv.org/abs/hep-th/9901001', '/works/doi:10.48550/arXiv.hep-th/9901001'],
        ['math.GT/0309136', '/works/doi:10.48550/arXiv.math/0309136'],
        ['1412.6980', '/works/doi:10.48550/arXiv.1412.6980'],
      ])('sends the arXiv ID %s as the DOI arXiv registered for it', async (id, path) => {
        routeFetch({ [path]: () => jsonResponse(ATTENTION) });
        const service = await getService();

        await service.search({ entityType: 'works', id }, createMockContext());

        expect(requests()).toEqual([path]);
      });

      it('sends the caller select on the DOI lookup', async () => {
        routeFetch({ [DOI_PATH]: () => jsonResponse(ATTENTION) });
        const service = await getService();

        await service.search(
          { entityType: 'works', id: '1706.03762', select: ['doi'] },
          createMockContext(),
        );

        expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,doi');
      });
    });

    /**
     * Characterization: every identifier form the previous release resolved sends the request it
     * sent then, and a miss outside the arXiv DOI prefix sends no landing-page lookup.
     */
    describe('identifiers that are not arXiv IDs', () => {
      it.each([
        ['10.1038/nature12373', '/works/doi:10.1038/nature12373'],
        ['12345678', '/works/pmid:12345678'],
        ['1234-5678', '/works/issn:1234-5678'],
        ['0000-0002-1825-0097', '/works/orcid:0000-0002-1825-0097'],
        ['013meh722', '/works/ror:013meh722'],
        ['PMC1234567', '/works/pmcid:PMC1234567'],
        ['W2741809807', '/works/W2741809807'],
        ['https://openalex.org/works/W2741809807', '/works/W2741809807'],
      ])('sends %s as before', async (id, path) => {
        routeFetch({ [path]: () => jsonResponse(ATTENTION) });
        const service = await getService();

        const result = await service.search({ entityType: 'works', id }, createMockContext());

        expect(requests()).toEqual([path]);
        expect(result.arxiv).toBeUndefined();
      });

      it('fails a DOI outside the arXiv prefix on its one 404', async () => {
        routeFetch({ '/works/doi:10.1038/nonexistent': html404 });

        const error = await failure('10.1038/nonexistent');

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'entity_not_found', path: '/works/doi:10.1038/nonexistent' },
        });
        expect(requests()).toEqual(['/works/doi:10.1038/nonexistent']);
      });

      it.each([
        ['authors', '/authors/1706.03762'],
        ['sources', '/sources/1706.03762'],
      ] as const)(
        'sends an arXiv-shaped id under %s as written, with no fallback',
        async (entityType, path) => {
          routeFetch({ [path]: html404 });
          const service = await getService();

          await expect(
            service.search({ entityType, id: '1706.03762' }, createMockContext()),
          ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });
          expect(requests()).toEqual([path]);
        },
      );
    });

    describe('the landing-page lookup', () => {
      it('finds a work without the DOI, refetches it with the caller select, and bills the list request', async () => {
        landingRoutes(() => listOf(landingRow('W7204606861', ARXIV_SOURCE)));
        const service = await getService();
        const ctx = createMockContext();

        const result = await service.search(
          { entityType: 'works', id: '10.48550/arXiv.2608.25542', select: ['authorships'] },
          ctx,
        );

        expect(requests()).toEqual([
          '/works/doi:10.48550/arXiv.2608.25542',
          `/works?filter=${LANDING_FILTER}&select=id,locations`,
          '/works/W7204606861',
        ]);
        expect(lastFetchUrl().searchParams.get('select')).toBe('id,display_name,authorships');
        expect(result.results).toEqual([
          { id: 'https://openalex.org/W7204606861', display_name: 'W7204606861' },
        ]);
        expect(result.arxiv).toEqual({ arxivId: '2608.25542', via: 'landing_page' });
        expect(getEnrichment(ctx).budget).toEqual({
          costUsd: 0.0001,
          remainingUsd: 0.5,
          resetsInSeconds: 99,
        });
      });

      /**
       * The landing-page lookup is a list request, and a list's default view leaves pulled works
       * out (gh #149) — an ID lookup answers whatever the work's status, so the fallback must too.
       */
      it('asks the landing-page list for pulled works, which the default view leaves out', async () => {
        landingRoutes(() => listOf(landingRow('W7204606861', ARXIV_SOURCE)));
        const service = await getService();

        await service.search({ entityType: 'works', id: '2608.25542' }, createMockContext());

        const landing = vi
          .mocked(globalThis.fetch)
          .mock.calls.map(([input]) => new URL(String(input)))
          .find((url) => url.pathname === '/works' && url.searchParams.has('filter'));
        expect(landing?.searchParams.get('include_pulled')).toBe('true');
        expect(landing?.searchParams.has('corpus')).toBe(false);
        expect(landing?.searchParams.has('include_parts')).toBe(false);
      });

      it('carries the dropped version through the landing-page path', async () => {
        landingRoutes(() => listOf(landingRow('W7204606861', ARXIV_SOURCE)));
        const service = await getService();

        const result = await service.search(
          { entityType: 'works', id: 'https://arxiv.org/abs/2608.25542v1' },
          createMockContext(),
        );

        expect(result.arxiv).toEqual({
          arxivId: '2608.25542',
          droppedVersion: 'v1',
          via: 'landing_page',
        });
      });

      it('counts only a row whose matching location arXiv itself serves', async () => {
        routeFetch({
          '/works/doi:10.48550/arXiv.1412.6980': html404,
          '/works': () =>
            listOf(
              landingRow('W4366084169', DEEP_BLUE, 'http://arxiv.org/abs/1412.6980'),
              landingRow('W1522301498', ARXIV_SOURCE, 'http://arxiv.org/abs/1412.6980'),
            ),
          '/works/W1522301498': () => work('W1522301498'),
        });
        const service = await getService();

        const result = await service.search(
          { entityType: 'works', id: '1412.6980' },
          createMockContext(),
        );

        expect(result.results[0]?.id).toBe('https://openalex.org/W1522301498');
        expect(requests().at(-1)).toBe('/works/W1522301498');
      });

      it('ignores an arXiv-served location at another page, and a location with no source', async () => {
        landingRoutes(() =>
          listOf(
            landingRow('W1', ARXIV_SOURCE, 'https://arxiv.org/abs/2608.25541'),
            landingRow('W2', null),
            { id: 'https://openalex.org/W3', locations: null },
          ),
        );

        const error = await failure();

        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.data).not.toHaveProperty('candidates');
        expect(requests()).toHaveLength(2);
      });
    });

    describe('the failure table', () => {
      it('fails a miss on both lookups as entity_not_found naming both', async () => {
        landingRoutes(() => listOf());

        const error = await failure();

        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.message).toBe(
          'No work in OpenAlex carries the DOI 10.48550/arXiv.2608.25542, and none has an arXiv location at its landing page https://arxiv.org/abs/2608.25542.',
        );
        expect(error.data).toMatchObject({ reason: 'entity_not_found', arxivId: '2608.25542' });
        expect(error.data).not.toHaveProperty('candidates');
        expect(error.data).not.toHaveProperty('fallbackFailedReason');
        expect(error.data).not.toHaveProperty('recovery');
        expect(requests()).toHaveLength(2);
      });

      it('fails rows none of which arXiv serves as the same miss', async () => {
        landingRoutes(() => listOf(landingRow('W4366084169', DEEP_BLUE)));

        const error = await failure();

        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.data).not.toHaveProperty('candidates');
        expect(requests()).toHaveLength(2);
      });

      it('lists two or more counted rows as candidates, with a hint to pass one', async () => {
        landingRoutes(() =>
          listOf(landingRow('W11', ARXIV_SOURCE), landingRow('W22', ARXIV_SOURCE)),
        );

        const error = await failure();

        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.message).toContain('2 works have an arXiv location at its landing page');
        expect(error.message).toContain('W11, W22');
        expect(error.data).toMatchObject({
          reason: 'entity_not_found',
          candidates: ['W11', 'W22'],
          recovery: { hint: expect.stringContaining('data.candidates') },
        });
        expect(requests()).toHaveLength(2);
      });

      it.each([
        ['an outage', 503, { error: 'Service Unavailable' }, 'upstream_unavailable', 3],
        [
          'a burst throttle after its retries',
          429,
          { error: 'Rate limit exceeded' },
          'rate_limited',
          3,
        ],
        [
          'a spent daily budget',
          429,
          { error: 'Rate limit exceeded', message: 'Insufficient budget. Resets at 21:31 UTC.' },
          'upstream_budget_exhausted',
          1,
        ],
        [
          'a query OpenAlex stopped as too slow',
          504,
          {
            error: 'Gateway timeout',
            message: 'Your query took longer than 9 seconds and was stopped before completing.',
            reason: 'query_timeout',
          },
          'upstream_timeout',
          1,
        ],
      ])(
        'keeps %s on the landing-page lookup a miss, naming the failure',
        async (_label, status, body, fallbackFailedReason, attempts) => {
          vi.useFakeTimers();
          landingRoutes(() => jsonResponse(body, status));

          const pending = failure();
          await vi.runAllTimersAsync();
          const error = await pending;

          expect(error.code).toBe(JsonRpcErrorCode.NotFound);
          expect(error.data).toMatchObject({
            reason: 'entity_not_found',
            fallbackFailedReason,
            recovery: { hint: expect.any(String) },
          });
          expect(requests()).toHaveLength(1 + attempts);
        },
      );

      it('says a retry may find the work after an outage, and to wait for the reset after a spent budget', async () => {
        vi.useFakeTimers();
        landingRoutes(() => jsonResponse({ error: 'Service Unavailable' }, 503));
        const outage = failure();
        await vi.runAllTimersAsync();
        expect((await outage).data.recovery).toEqual({
          hint: expect.stringMatching(/^Retry the call/),
        });

        landingRoutes(
          () =>
            new Response(
              JSON.stringify({ error: 'Rate limit exceeded', message: 'Insufficient budget.' }),
              { status: 429, headers: { 'Retry-After': '39436' } },
            ),
        );
        const spent = failure();
        await vi.runAllTimersAsync();
        const { data } = await spent;
        expect(data.recovery).toEqual({
          hint: expect.stringMatching(
            /Retry after the budget refills, which it does once a day\.$/,
          ),
        });
        // The miss carries no countdown for the hint to point to.
        expect(data).not.toHaveProperty('retryAfter');
      });

      it.each([
        ['an HTML body', () => new Response('<!DOCTYPE html><p>busy</p>', { status: 200 })],
        ['a truncated body', () => new Response('{"results": [', { status: 200 })],
        ['a body with no results array', () => jsonResponse({ meta: { count: 1 } })],
      ])(
        'keeps %s from the landing-page lookup a miss as upstream_unavailable',
        async (_label, body) => {
          vi.useFakeTimers();
          landingRoutes(body);

          const pending = failure();
          await vi.runAllTimersAsync();
          const error = await pending;

          expect(error.code).toBe(JsonRpcErrorCode.NotFound);
          expect(error.data).toMatchObject({ fallbackFailedReason: 'upstream_unavailable' });
        },
      );

      /**
       * A list OpenAlex stopped after 5 seconds holds only some of the matches, so one without the
       * work does not show that OpenAlex lacks it. A work it does hold has the page. (gh #186)
       */
      it('resolves to the one work a stopped landing-page list holds', async () => {
        landingRoutes(() =>
          jsonResponse({
            meta: { count: 1, timed_out: true },
            results: [landingRow('W7204606861', ARXIV_SOURCE)],
          }),
        );
        const service = await getService();

        const result = await service.search(
          { entityType: 'works', id: '2608.25542' },
          createMockContext(),
        );

        expect(result.results[0]?.id).toBe('https://openalex.org/W7204606861');
        expect(requests()).toHaveLength(3);
      });

      it.each([
        ['no row', () => []],
        ['only a row arXiv does not serve', () => [landingRow('W4366084169', DEEP_BLUE)]],
      ])(
        'keeps a landing-page list stopped with %s a miss as upstream_timeout',
        async (_label, rows) => {
          landingRoutes(() =>
            jsonResponse({ meta: { count: rows().length, timed_out: true }, results: rows() }),
          );

          const error = await failure();

          expect(error.code).toBe(JsonRpcErrorCode.NotFound);
          expect(error.message).not.toContain('none has an arXiv location');
          expect(error.data).toMatchObject({
            reason: 'entity_not_found',
            fallbackFailedReason: 'upstream_timeout',
            recovery: { hint: expect.stringMatching(/^Retry the call/) },
          });
          expect(requests()).toHaveLength(2);
        },
      );

      it.each([
        [
          400,
          { error: 'Invalid query parameters error.', message: 'bogus.' },
          JsonRpcErrorCode.InvalidParams,
        ],
        [401, { error: 'Unauthorized' }, JsonRpcErrorCode.Unauthorized],
        [403, { error: 'Forbidden' }, JsonRpcErrorCode.Forbidden],
      ])('throws a %s on the landing-page lookup as classified', async (status, body, code) => {
        landingRoutes(() => jsonResponse(body, status));

        const error = await failure();

        expect(error.code).toBe(code);
        expect(error.data).not.toHaveProperty('fallbackFailedReason');
        expect(requests()).toHaveLength(2);
      });

      it('propagates a caller cancellation during the landing-page lookup instead of degrading it', async () => {
        const controller = new AbortController();
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          const { pathname } = new URL(String(input));
          if (pathname === '/works/doi:10.48550/arXiv.2608.25542') {
            return Promise.resolve(html404());
          }
          if (pathname === '/works') {
            setTimeout(() => controller.abort(), 0);
            return hang(init);
          }
          return Promise.reject(new Error(`unmocked fetch: ${pathname}`));
        });

        const error = await failure('2608.25542', createMockContext({ signal: controller.signal }));

        expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(error.data ?? {}).not.toHaveProperty('fallbackFailedReason');
        expect(requests()).toHaveLength(2);
      });

      it.each([
        ['a 404', html404, JsonRpcErrorCode.NotFound, 'entity_not_found'],
        [
          'an outage',
          () => jsonResponse({ error: 'Service Unavailable' }, 503),
          JsonRpcErrorCode.ServiceUnavailable,
          'upstream_unavailable',
        ],
      ])('throws %s on the refetch as classified', async (_label, refetch, code, reason) => {
        vi.useFakeTimers();
        landingRoutes(() => listOf(landingRow('W7204606861', ARXIV_SOURCE)), refetch);

        const pending = failure();
        await vi.runAllTimersAsync();
        const error = await pending;

        expect(error.code).toBe(code);
        expect(error.data).toMatchObject({ reason, path: '/works/W7204606861' });
        expect(error.data).not.toHaveProperty('fallbackFailedReason');
      });

      it('fails the DOI lookup other than by a 404 as before, with no landing-page lookup', async () => {
        vi.useFakeTimers();
        routeFetch({ [DOI_PATH]: () => jsonResponse({ error: 'Service Unavailable' }, 503) });

        const pending = failure('1706.03762');
        await vi.runAllTimersAsync();
        const error = await pending;

        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(requests()).toEqual([DOI_PATH, DOI_PATH, DOI_PATH]);
      });
    });

    describe('the 45-second fallback window', () => {
      it('settles a slow DOI miss and a hung landing-page lookup inside the window', async () => {
        vi.useFakeTimers();
        let doiAttempts = 0;
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          const { pathname } = new URL(String(input));
          // Two DOI attempts time out before the third answers 404; the list request never answers.
          if (pathname === '/works/doi:10.48550/arXiv.2608.25542') {
            doiAttempts += 1;
            return doiAttempts < 3 ? hang(init) : Promise.resolve(html404());
          }
          if (pathname === '/works') return hang(init);
          return Promise.reject(new Error(`unmocked fetch: ${pathname}`));
        });
        const service = await getService();
        const startedAt = Date.now();
        let settledAt = 0;

        const pending = service
          .search({ entityType: 'works', id: '2608.25542' }, createMockContext())
          .finally(() => {
            settledAt = Date.now();
          });
        const outcome = expect(pending).rejects.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'entity_not_found', fallbackFailedReason: 'upstream_timeout' },
        });
        await vi.runAllTimersAsync();
        await outcome;

        expect(doiAttempts).toBe(3);
        expect(settledAt - startedAt).toBeLessThanOrEqual(45_000);
        // The DOI phase alone took over 20 s, so the window — not the list request's own retry
        // budget, which outlasts what was left — is what ended the call.
        expect(settledAt - startedAt).toBeGreaterThan(40_000);
      });

      it('sends no landing-page lookup when the DOI lookup used up the window', async () => {
        vi.useFakeTimers();
        let doiAttempts = 0;
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const { pathname } = new URL(String(input));
          if (pathname === '/works/doi:10.48550/arXiv.2608.25542') {
            doiAttempts += 1;
            // Two throttles that each ask for 25 s, then the 404 — 50 s in.
            return Promise.resolve(
              doiAttempts < 3
                ? new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
                    status: 429,
                    headers: { 'Retry-After': '25' },
                  })
                : html404(),
            );
          }
          return Promise.reject(new Error(`unmocked fetch: ${pathname}`));
        });

        const pending = failure();
        await vi.runAllTimersAsync();
        const error = await pending;

        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.data).toMatchObject({ fallbackFailedReason: 'upstream_timeout' });
        expect(requests()).toEqual(Array(3).fill('/works/doi:10.48550/arXiv.2608.25542'));
      });
    });

    describe('as a resolve_name query', () => {
      async function infer(query: string, requested?: AutocompleteEntityType) {
        const { inferIdentifier } = await import('@/services/openalex/openalex-service.js');
        return inferIdentifier(query, requested);
      }

      it.each([
        ['1706.03762', undefined],
        ['arXiv:1706.03762v5', 'authors'],
        ['https://arxiv.org/abs/1706.03762', 'keywords'],
        ['10.48550/arXiv.1706.03762', 'funders'],
        ['https://doi.org/10.48550/arXiv.1706.03762', 'works'],
      ] as const)('reads %s as an arXiv ID of a work under entity_type %s', async (query, type) => {
        expect(await infer(query, type)).toEqual({
          entityTypes: ['works'],
          id: 'doi:10.48550/arXiv.1706.03762',
          scheme: 'arxiv',
        });
      });

      it.each([
        ['10.1038/nature12373', 'doi'],
        ['0000-0002-1825-0097', 'orcid'],
        ['1234-5678', 'issn'],
        ['PMC1234567', 'pmcid'],
        ['12345678', 'pmid'],
      ])('keeps %s under its own scheme %s', async (query, scheme) => {
        expect((await infer(query))?.scheme).toBe(scheme);
      });

      it('carries how the work was found, and a tie or failed lookup past the plain miss', async () => {
        const service = await getService();
        const arxiv = {
          entityTypes: ['works'] as const,
          id: 'doi:10.48550/arXiv.x',
          scheme: 'arxiv',
        };

        landingRoutes(() => listOf(landingRow('W7204606861', ARXIV_SOURCE)));
        const hit = await service.resolveIdentifier(
          arxiv,
          createMockContext(),
          undefined,
          '2608.25542v1',
        );
        expect(hit).toEqual({
          results: [expect.objectContaining({ id: 'https://openalex.org/W7204606861' })],
          arxiv: { arxivId: '2608.25542', droppedVersion: 'v1', via: 'landing_page' },
        });

        landingRoutes(() => listOf(landingRow('W1', ARXIV_SOURCE), landingRow('W2', ARXIV_SOURCE)));
        const tie = await service.resolveIdentifier(
          arxiv,
          createMockContext(),
          undefined,
          '2608.25542',
        );
        expect(tie).toEqual({ results: [], arxivMiss: { candidates: ['W1', 'W2'] } });

        landingRoutes(() =>
          jsonResponse({ error: 'Rate limit exceeded', message: 'Insufficient budget.' }, 429),
        );
        const spent = await service.resolveIdentifier(
          arxiv,
          createMockContext(),
          undefined,
          '2608.25542',
        );
        expect(spent).toEqual({
          results: [],
          arxivMiss: { fallbackFailedReason: 'upstream_budget_exhausted' },
        });

        landingRoutes(() => listOf());
        const plain = await service.resolveIdentifier(
          arxiv,
          createMockContext(),
          undefined,
          '2608.25542',
        );
        expect(plain).toEqual({ results: [] });
      });
    });

    /** `deadlineMs` bounds every request a search sends, the singleton's and the list's alike. */
    describe('a caller deadline', () => {
      it('fails a hung list request as upstream_timeout once the deadline passes', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation((_input, init) => hang(init));
        const service = await getService();
        const startedAt = Date.now();
        let settledAt = 0;

        const pending = service
          .search(
            { entityType: 'works', filters: { cites: 'W1' }, deadlineMs: 15_000 },
            createMockContext(),
          )
          .finally(() => {
            settledAt = Date.now();
          });
        const outcome = expect(pending).rejects.toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'upstream_timeout', path: '/works' },
        });
        await vi.runAllTimersAsync();
        await outcome;

        expect(settledAt - startedAt).toBe(15_000);
      });

      it('sends nothing once the deadline has already passed', async () => {
        const service = await getService();

        await expect(
          service.search({ entityType: 'works', id: 'W1', deadlineMs: 0 }, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'upstream_timeout', path: '/works/W1' },
        });
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });

      it('gives the landing-page lookup the smaller of the window and the deadline', async () => {
        vi.useFakeTimers();
        vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
          const { pathname } = new URL(String(input));
          if (pathname === '/works/doi:10.48550/arXiv.2608.25542') {
            return Promise.resolve(html404());
          }
          return hang(init);
        });
        const service = await getService();
        const startedAt = Date.now();
        let settledAt = 0;

        const pending = service
          .search(
            { entityType: 'works', id: '2608.25542', deadlineMs: 12_000 },
            createMockContext(),
          )
          .finally(() => {
            settledAt = Date.now();
          });
        const outcome = expect(pending).rejects.toMatchObject({
          data: { fallbackFailedReason: 'upstream_timeout' },
        });
        await vi.runAllTimersAsync();
        await outcome;

        expect(settledAt - startedAt).toBe(12_000);
      });
    });
  });

  /**
   * Lowercase bare native OpenAlex IDs route to by-ID lookup with uppercase canonical IDs, keeping
   * `mayBeName` fallback on 404, `keywords` bypass, and `C`/`K`/`V` exclusions. (gh #159)
   */
  describe('lowercase bare OpenAlex IDs (gh #159)', () => {
    async function infer(query: string, requested?: AutocompleteEntityType) {
      const { inferIdentifier } = await import('@/services/openalex/openalex-service.js');
      return inferIdentifier(query, requested);
    }

    it.each([
      ['w4298487478', 'works', 'W4298487478'],
      ['a5023888391', 'authors', 'A5023888391'],
      ['s137773608', 'sources', 'S137773608'],
      ['i241749', 'institutions', 'I241749'],
      ['t10159', 'topics', 'T10159'],
      ['p4310320990', 'publishers', 'P4310320990'],
      ['f4320306076', 'funders', 'F4320306076'],
      ['g417894356', 'awards', 'G417894356'],
    ] as const)(
      'routes lowercase bare %s as %s with canonical %s and mayBeName',
      async (query, entityType, canonical) => {
        expect(await infer(query)).toEqual({
          entityTypes: [entityType],
          id: canonical,
          scheme: 'openalex',
          mayBeName: true,
        });
      },
    );

    it.each(['c2778407487', 'k12345', 'v137773608'])(
      'keeps non-routable lowercase prefix %s on autocomplete',
      async (query) => {
        expect(await infer(query)).toBeUndefined();
      },
    );

    it('keeps lowercase bare native-ID shapes on autocomplete under entity_type keywords', async () => {
      expect(await infer('p53', 'keywords')).toBeUndefined();
      expect(await infer('w4298487478', 'keywords')).toBeUndefined();
    });

    it('keeps OpenAlex URL forms routed without mayBeName', async () => {
      expect(await infer('https://openalex.org/w4298487478')).toEqual({
        entityTypes: ['works'],
        id: 'W4298487478',
        scheme: 'openalex',
      });
    });
  });

  /**
   * Post-400 head probe when OpenAlex rejects a dotted select field: retired heads surface
   * OpenAlex's replacement notice (`upstream_invalid_params_other`), while invalid or newly added
   * heads and probe failures keep the original `upstream_invalid_params` error. (gh #160)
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
    const SDG_AURORA_ID_400 = {
      error: 'Invalid query parameters error.',
      message: `sustainable_development_goals_aurora.id is not a valid select field. Valid fields for select are: ${'id, doi, title, display_name, '.repeat(30)}created_date.`,
    };
    const SDG_AURORA_REMOVED_400 = {
      error: 'Invalid query parameters error.',
      message:
        'sustainable_development_goals_aurora was removed on 2 November 2026 (deprecated since October 2026). Use sustainable_development_goals. See https://help.openalex.org/api/deprecations/',
    };

    /**
     * OpenAlex as a key with a spent daily budget meets it: every list request is refused with the
     * budget 429 before `select` is read, while a by-ID request is free and validated as usual.
     * `<head>,_probe` answers `probed`; any other by-ID `select` answers `rejected`. Returns every
     * URL asked for. (gh #167)
     */
    function spendBudget(
      head: string,
      rejected: Record<string, string>,
      probed: Record<string, string>,
    ): URL[] {
      const urls: URL[] = [];
      vi.mocked(globalThis.fetch).mockImplementation((input) => {
        const url = new URL(String(input));
        urls.push(url);
        if (/^\/[a-z]+$/.test(url.pathname)) {
          return Promise.resolve(
            jsonResponse(
              {
                error: 'Rate limit exceeded',
                message:
                  'Insufficient budget. This request costs $0.0001 but you only have $0 remaining. Resets at 21:31 UTC.',
              },
              429,
            ),
          );
        }
        return Promise.resolve(
          jsonResponse(
            url.searchParams.get('select') === `${head},_probe` ? probed : rejected,
            400,
          ),
        );
      });
      return urls;
    }

    /** The probe repeats the path of the request OpenAlex rejected, byte for byte. (gh #167) */
    it.each<[entityType: EntityType, id: string, path: string]>([
      ['works', 'W2741809807', '/works/W2741809807'],
      ['works', '10.7717/peerj.4375', '/works/doi:10.7717/peerj.4375'],
      ['works', '10.1000/a#b?c', '/works/doi:10.1000/a%23b%3Fc'],
      ['works', 'pmid:29456894', '/works/pmid:29456894'],
      ['works', '1706.03762', '/works/doi:10.48550/arXiv.1706.03762'],
      ['authors', '0000-0001-6187-6610', '/authors/orcid:0000-0001-6187-6610'],
    ])(
      'surfaces retirement guidance looking up %s by %s with the daily budget spent',
      async (entityType, id, path) => {
        const urls = spendBudget('volume', VOLUME_ID_400, VOLUME_RETIRED_400);

        const service = await getService();
        const err = (await service
          .search({ entityType, id, select: ['volume.id'] }, createMockContext())
          .catch((e) => e)) as { code: unknown; message: string; data: Record<string, unknown> };

        expect(urls.map((url) => url.pathname)).toEqual([path, path]);
        expect(urls[1]?.searchParams.get('select')).toBe('volume,_probe');
        expect(urls[1]?.searchParams.has('per_page')).toBe(false);
        expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(err.message).toBe(VOLUME_RETIRED_400.message);
        expect(err.message).not.toContain('Did you mean:');
        expect(err.data).toMatchObject({
          reason: 'upstream_invalid_params_other',
          path,
          upstreamError: VOLUME_RETIRED_400.error,
          upstreamMessage: VOLUME_RETIRED_400.message,
        });
      },
    );

    it('surfaces removal guidance on a lookup with the daily budget spent', async () => {
      const urls = spendBudget(
        'sustainable_development_goals_aurora',
        SDG_AURORA_ID_400,
        SDG_AURORA_REMOVED_400,
      );

      const service = await getService();
      await expect(
        service.search(
          {
            entityType: 'works',
            id: 'W2741809807',
            select: ['sustainable_development_goals_aurora.id'],
          },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        message: SDG_AURORA_REMOVED_400.message,
        data: { reason: 'upstream_invalid_params_other' },
      });
      expect(urls).toHaveLength(2);
    });

    it.each(['foo.bar', 'host_venue.id'])(
      'keeps upstream_invalid_params for %s, whose head is not retired, on a lookup',
      async (dotted) => {
        const head = dotted.slice(0, dotted.indexOf('.'));
        const invalid = (field: string) => ({
          error: 'Invalid query parameters error.',
          message: `${field} is not a valid select field. Valid fields for select are: id, doi, title.`,
        });
        const urls = spendBudget(head, invalid(dotted), invalid(head));

        const service = await getService();
        const err = (await service
          .search({ entityType: 'works', id: 'W2741809807', select: [dotted] }, createMockContext())
          .catch((e) => e)) as { message: string; data: Record<string, unknown> };

        expect(urls.map((url) => url.pathname)).toEqual([
          '/works/W2741809807',
          '/works/W2741809807',
        ]);
        expect(err.message).toContain(`${dotted} is not a valid select field.`);
        expect(err.data).toMatchObject({ reason: 'upstream_invalid_params' });
      },
    );

    /** A list request probes its list with one record. */
    it.each<[label: string, params: { entityType: EntityType; id?: string }, path: string]>([
      ['a works list', { entityType: 'works' }, '/works'],
      ['a funders list', { entityType: 'funders' }, '/funders'],
    ])('probes the list with per_page=1 for %s', async (_label, params, path) => {
      const urls: URL[] = [];
      vi.mocked(globalThis.fetch).mockImplementation((input) => {
        const url = new URL(String(input));
        urls.push(url);
        const probe = url.searchParams.get('select') === 'volume,_probe';
        return Promise.resolve(jsonResponse(probe ? VOLUME_RETIRED_400 : VOLUME_ID_400, 400));
      });

      const service = await getService();
      await expect(
        service.search({ ...params, select: ['volume.id'] }, createMockContext()),
      ).rejects.toMatchObject({
        message: VOLUME_RETIRED_400.message,
        data: { reason: 'upstream_invalid_params_other' },
      });

      expect(urls.map((url) => url.pathname)).toEqual([path, path]);
      const { searchParams: sent } = urls[1] as URL;
      sent.delete('api_key');
      expect(Object.fromEntries(sent)).toEqual({ select: 'volume,_probe', per_page: '1' });
    });

    it('surfaces removal guidance for sustainable_development_goals_aurora.id and future retired fields', async () => {
      const FUTURE_RETIRED = {
        error: 'Invalid query parameters error.',
        message: 'legacy_metrics was retired on 1 January 2027. Use current_metrics instead.',
      };
      for (const [dotted, head, initial, retired] of [
        [
          'sustainable_development_goals_aurora.id',
          'sustainable_development_goals_aurora',
          SDG_AURORA_ID_400,
          SDG_AURORA_REMOVED_400,
        ],
        [
          'legacy_metrics.nested.score',
          'legacy_metrics',
          {
            error: 'Invalid query parameters error.',
            message: 'legacy_metrics.nested.score is not a valid select field.',
          },
          FUTURE_RETIRED,
        ],
      ] as const) {
        vi.mocked(globalThis.fetch).mockReset();
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const url = new URL(String(input));
          if (url.searchParams.get('select') === `${head},_probe`) {
            return Promise.resolve(jsonResponse(retired, 400));
          }
          return Promise.resolve(jsonResponse(initial, 400));
        });

        const service = await getService();
        const err = (await service
          .search({ entityType: 'works', select: [dotted] }, createMockContext())
          .catch((e) => e)) as { code: unknown; message: string; data: Record<string, unknown> };

        expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(err.message).toBe(retired.message);
        expect(err.data).toMatchObject({
          reason: 'upstream_invalid_params_other',
          upstreamError: retired.error,
          upstreamMessage: retired.message,
        });
      }
    });

    it.each([
      ['foo.bar', 'foo', 'foo is not a valid select field. Valid fields for select are: id, doi.'],
      [
        'summary_stats.h_index',
        'summary_stats',
        'summary_stats is not a valid select field. Valid fields for select are: id, doi.',
      ],
      [
        'grants.funder',
        'grants',
        'grants is not a valid select field. Valid fields for select are: id, doi.',
      ],
      [
        'host_venue.id',
        'host_venue',
        'host_venue is not a valid select field. Valid fields for select are: id, doi.',
      ],
      [
        'ai_disclosure.status',
        'ai_disclosure',
        '_probe is not a valid select field. Valid fields for select are: id, ai_disclosure.',
      ],
    ])(
      'keeps original upstream_invalid_params when %s probe returns generic 400',
      async (dotted, head, probeMsg) => {
        const initialMsg = `${dotted} is not a valid select field. Valid fields for select are: ${'id, doi, title, '.repeat(35)}created_date.`;
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const url = new URL(String(input));
          if (url.searchParams.get('select') === `${head},_probe`) {
            return Promise.resolve(
              jsonResponse({ error: 'Invalid query parameters error.', message: probeMsg }, 400),
            );
          }
          return Promise.resolve(
            jsonResponse({ error: 'Invalid query parameters error.', message: initialMsg }, 400),
          );
        });

        const service = await getService();
        const err = (await service
          .search({ entityType: 'works', select: [dotted] }, createMockContext())
          .catch((e) => e)) as { code: unknown; message: string; data: Record<string, unknown> };

        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
        expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(err.message).toMatch(
          new RegExp(`^${dotted.replace('.', '\\.')} is not a valid select field\\.`),
        );
        expect(err.data).toMatchObject({ reason: 'upstream_invalid_params' });
      },
    );

    it.each([
      ['HTTP 200', () => Promise.resolve(jsonResponse({ meta: { count: 1 }, results: [] }, 200))],
      ['HTTP 429', () => Promise.resolve(jsonResponse({ error: 'Rate limit exceeded' }, 429))],
      ['HTTP 503', () => Promise.resolve(jsonResponse({ error: 'Service unavailable' }, 503))],
      ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    ])(
      'discards probe on %s (without retrying probe) and throws original 400',
      async (_label, probeAnswer) => {
        vi.mocked(globalThis.fetch).mockImplementation((input) => {
          const url = new URL(String(input));
          if (url.searchParams.get('select') === 'volume,_probe') {
            return probeAnswer();
          }
          return Promise.resolve(jsonResponse(VOLUME_ID_400, 400));
        });

        const service = await getService();
        const err = (await service
          .search(
            { entityType: 'works', id: 'W2741809807', select: ['volume.id'] },
            createMockContext(),
          )
          .catch((e) => e)) as { code: unknown; message: string; data: Record<string, unknown> };

        // Exactly 2 fetches: initial 400 + 1 non-retried probe.
        expect(globalThis.fetch).toHaveBeenCalledTimes(2);
        expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(err.message).toMatch(/^volume\.id is not a valid select field\./);
        expect(err.data).toMatchObject({ reason: 'upstream_invalid_params' });
      },
    );

    it('discards a hung probe at its 5s cap without retrying and throws original 400', async () => {
      vi.useFakeTimers();
      vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
        const url = new URL(String(input));
        if (url.searchParams.get('select') === 'volume,_probe') {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }
        return Promise.resolve(jsonResponse(VOLUME_ID_400, 400));
      });

      const service = await getService();
      const startedAt = Date.now();
      let settledAt = 0;
      const pending = service
        .search(
          { entityType: 'works', id: 'W2741809807', select: ['volume.id'] },
          createMockContext(),
        )
        .catch((e) => {
          settledAt = Date.now();
          return e;
        });
      await vi.runAllTimersAsync();
      const err = (await pending) as {
        code: unknown;
        message: string;
        data: Record<string, unknown>;
      };

      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      expect(settledAt - startedAt).toBe(5_000);
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data).toMatchObject({ reason: 'upstream_invalid_params' });
    });

    it('discards a message-less probe 400 and keeps the original upstream_invalid_params error', async () => {
      vi.mocked(globalThis.fetch)
        .mockResolvedValueOnce(jsonResponse(VOLUME_ID_400, 400))
        .mockResolvedValueOnce(jsonResponse({ error: 'Invalid query parameters error.' }, 400));

      const service = await getService();
      await expect(
        service.search(
          { entityType: 'works', id: 'W2741809807', select: ['volume.id'] },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'upstream_invalid_params' },
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('rethrows immediately when caller AbortSignal aborts during the probe and redacts credentials', async () => {
      mockConfig.apiKey = 'secret-probe-key';
      let probeUrlSawSecret = false;
      const controller = new AbortController();
      vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
        const url = new URL(String(input));
        if (url.searchParams.get('select') === 'volume,_probe') {
          probeUrlSawSecret = url.searchParams.get('api_key') === 'secret-probe-key';
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
            queueMicrotask(() =>
              controller.abort(new DOMException('Caller cancelled', 'AbortError')),
            );
          });
        }
        return Promise.resolve(jsonResponse(VOLUME_ID_400, 400));
      });

      const service = await getService();
      const err = (await service
        .search(
          { entityType: 'works', id: 'W2741809807', select: ['volume.id'] },
          createMockContext({ signal: controller.signal }),
        )
        .catch((e) => e)) as { message?: string; data?: Record<string, unknown> };

      expect(probeUrlSawSecret).toBe(true);
      expect(err.data?.reason).not.toBe('upstream_invalid_params');
      expect(err.data?.reason).not.toBe('upstream_invalid_params_other');
      expect(String(err.message ?? '')).not.toContain('secret-probe-key');
    });

    it('skips probing for non-dotted select 400s and filter 400s', async () => {
      vi.mocked(globalThis.fetch)
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: 'Invalid query parameters error.',
              message: 'foo.bar is not a valid field. Valid fields are: id.',
            },
            400,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: 'Invalid query parameters error.',
              message: 'bogus is not a valid select field. Valid fields for select are: id.',
            },
            400,
          ),
        );
      const service = await getService();
      await expect(
        service.search({ entityType: 'works', filters: { 'foo.bar': '1' } }, createMockContext()),
      ).rejects.toMatchObject({ data: { reason: 'upstream_invalid_params' } });
      await expect(
        service.search({ entityType: 'works', select: ['bogus'] }, createMockContext()),
      ).rejects.toMatchObject({ data: { reason: 'upstream_invalid_params' } });
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });
  });

  /**
   * `analyze()` reconciles `meta.groups_count` to `data.group_by.length` regardless of upstream
   * `data.meta.groups_count` (mismatched number, null, or omitted). (gh #161)
   */
  describe('analyze groups_count reconciliation (gh #161)', () => {
    it.each([
      ['a mismatched smaller number', 3],
      ['a mismatched larger number', 99],
      ['null', null],
      ['omitted', undefined],
    ])(
      'sets meta.groups_count to group_by.length when upstream sends %s',
      async (_label, upstreamCount) => {
        const groupBy = [
          { key: 'Q48', key_display_name: 'Asia', count: 23976829 },
          { key: 'Q46', key_display_name: 'Europe', count: 13603770 },
          { key: 'Q49', key_display_name: 'North America', count: 10266879 },
          { key: 'Q18', key_display_name: 'South America', count: 4425723 },
          { key: 'Q15', key_display_name: 'Africa', count: 2136755 },
          { key: 'Q55643', key_display_name: 'Oceania', count: 805604 },
          { key: 'Q51', key_display_name: 'Antarctica', count: 5 },
        ];
        routeFetch({
          '/authors': () =>
            jsonResponse({
              meta: {
                count: 100733075,
                ...(upstreamCount !== undefined && { groups_count: upstreamCount }),
              },
              group_by: groupBy,
            }),
        });

        const service = await getService();
        const result = await service.analyze(
          { entityType: 'authors', groupBy: 'last_known_institutions.continent', perPage: 3 },
          createMockContext(),
        );
        expect(result.meta.groups_count).toBe(7);
        expect(result.groups).toHaveLength(7);
      },
    );

    it('sets meta.groups_count to 0 when group_by is empty despite nonzero upstream groups_count', async () => {
      routeFetch({
        '/works': () =>
          jsonResponse({
            meta: { count: 75, groups_count: 2 },
            group_by: [],
          }),
      });

      const service = await getService();
      const result = await service.analyze(
        { entityType: 'works', groupBy: 'publication_year' },
        createMockContext(),
      );
      expect(result.meta.groups_count).toBe(0);
    });
  });
});
