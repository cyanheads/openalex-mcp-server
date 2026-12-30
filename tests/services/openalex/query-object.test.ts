/**
 * @fileoverview Tests for the query-object route: the requests it sends through the real client,
 * and the refusals that come back.
 * @module services/openalex/query-object.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAlexClient } from '@/services/openalex/openalex-client.js';
import { runQueryObject, translateToQueryObject } from '@/services/openalex/query-object.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ apiKey: 'test-key', mailto: '', baseUrl: 'https://api.openalex.org' }),
}));

const TRANSLATED = {
  oxurl: '/works?filter=publication_year:2023&corpus=all',
  oqo: {
    get_rows: 'works',
    corpus: 'all',
    filter_rows: [{ column_id: 'publication_year', value: 2023 }],
  },
  validation: { valid: true, errors: [], warnings: [] },
};

const DEADLINE = { deadlineMs: 45_000 };

function answer(status: number, body: unknown): void {
  vi.mocked(globalThis.fetch).mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  );
}

/** The one request sent, as its method, URL, and parsed body. */
function sentRequest() {
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  const [input, init] = vi.mocked(globalThis.fetch).mock.calls[0] as [URL | string, RequestInit];
  return { method: init.method, url: new URL(String(input)), body: JSON.parse(String(init.body)) };
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('translateToQueryObject', () => {
  it('posts the filter string and corpus as one encoded list URL', async () => {
    answer(200, TRANSLATED);
    const oqo = await translateToQueryObject(
      new OpenAlexClient(),
      {
        entityType: 'works',
        filter: 'title.search:R&D + "a b",publication_year:2023',
        corpus: 'all',
      },
      createMockContext(),
      DEADLINE,
    );

    const { method, url, body } = sentRequest();
    expect(method).toBe('POST');
    expect(url.pathname).toBe('/query');
    const translated = new URL(body.oxurl, 'https://api.openalex.org');
    expect(translated.pathname).toBe('/works');
    expect(Object.fromEntries(translated.searchParams)).toEqual({
      filter: 'title.search:R&D + "a b",publication_year:2023',
      corpus: 'all',
    });
    expect(oqo).toEqual(TRANSLATED.oqo);
  });

  it('names the entity type alone when nothing narrows it', async () => {
    answer(200, { oqo: { get_rows: 'authors' } });
    await translateToQueryObject(
      new OpenAlexClient(),
      { entityType: 'authors' },
      createMockContext(),
      DEADLINE,
    );
    expect(sentRequest().body).toEqual({ oxurl: '/authors' });
  });

  it('fails a filter OpenAlex cannot translate, under its message, without a retry', async () => {
    const message = "'!0..10' is not a value for cited_by_count.";
    answer(400, {
      oqo: { get_rows: 'works', filter_rows: [{ column_id: 'x', value: 'W1|'.repeat(4_000) }] },
      validation: {
        valid: false,
        errors: [{ type: 'invalid_value', message, location: 'filter_rows[0].value' }],
      },
    });
    await expect(
      translateToQueryObject(
        new OpenAlexClient(),
        { entityType: 'works', filter: 'cited_by_count:!0..10' },
        createMockContext(),
        DEADLINE,
      ),
    ).rejects.toMatchObject({ message, data: { reason: 'upstream_invalid_params_other' } });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('fails an answer that holds no query', async () => {
    answer(200, { oqo: null, validation: { valid: true, errors: [] } });
    await expect(
      translateToQueryObject(
        new OpenAlexClient(),
        { entityType: 'works' },
        createMockContext(),
        DEADLINE,
      ),
    ).rejects.toMatchObject({ data: { reason: 'upstream_unavailable' } });
  });
});

describe('runQueryObject', () => {
  it('sends the query and view in the body and the parameters in the URL', async () => {
    answer(200, { meta: { count: 1 }, results: [] });
    await runQueryObject(
      new OpenAlexClient(),
      {
        oqo: TRANSLATED.oqo,
        params: { per_page: '5', include_parts: 'true' },
        view: { select: 'id' },
      },
      createMockContext(),
      DEADLINE,
    );

    const { method, url, body } = sentRequest();
    expect(method).toBe('POST');
    expect(url.pathname).toBe('/');
    expect(url.searchParams.get('per_page')).toBe('5');
    expect(url.searchParams.get('include_parts')).toBe('true');
    expect(body).toEqual({ oqo: TRANSLATED.oqo, select: 'id' });
  });

  it('fails before sending once the deadline has passed', async () => {
    await expect(
      runQueryObject(
        new OpenAlexClient(),
        { oqo: TRANSLATED.oqo, params: {} },
        createMockContext(),
        {
          deadlineMs: 0,
        },
      ),
    ).rejects.toMatchObject({ data: { reason: 'upstream_timeout' } });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
