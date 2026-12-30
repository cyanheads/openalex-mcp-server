/**
 * @fileoverview Tests for what OpenAlex holds about a work's links beyond the works filters. Every
 * request goes through the real `OpenAlexClient` over a stubbed `fetch`.
 * @module services/openalex/work-links.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAlexClient } from '@/services/openalex/openalex-client.js';
import { readReferenceList, readReviews } from '@/services/openalex/work-links.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ apiKey: 'test-key', mailto: '', baseUrl: 'https://api.openalex.org' }),
}));

const DEADLINE = { deadlineMs: 45_000 };

/** Answer each request in turn, repeating the last answer. */
function answerWith(...answers: { body: unknown; status?: number }[]): void {
  let sent = 0;
  vi.mocked(globalThis.fetch).mockImplementation(() => {
    const { body, status = 200 } = answers[Math.min(sent++, answers.length - 1)] as {
      body: unknown;
      status?: number;
    };
    return Promise.resolve(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });
}

const sentUrls = (): URL[] =>
  vi.mocked(globalThis.fetch).mock.calls.map(([input]) => new URL(String(input)));

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('readReferenceList (gh #196)', () => {
  const read = (workId = 'W2741809807', options: { deadlineMs: number } = DEADLINE) =>
    readReferenceList(new OpenAlexClient(), workId, createMockContext(), options);

  /** Lines of W2741809807 as OpenAlex sends them (live, 2026-12-29). */
  const MATCHED = {
    raw_reference_string:
      'Antelman. 2017. Leveraging the growth of open access in library collection decision making',
    raw_doi: null,
    work_id: 'https://openalex.org/W3012252063',
  };
  const MATCHED_BY_DOI = {
    raw_reference_string: null,
    raw_doi: 'https://doi.org/10.1016/j.joi.2016.08.002',
    work_id: 'https://openalex.org/W2520991028',
  };
  const UNMATCHED = {
    raw_reference_string: 'Suber. 2008. Gratis and libre open access',
    raw_doi: null,
    work_id: null,
  };

  it('asks for the whole list of the resolved work, with no parameters of its own', async () => {
    answerWith({ body: { references: [UNMATCHED] } });
    await read();
    const [url] = sentUrls();
    expect(url?.pathname).toBe('/works/W2741809807/references');
    expect([...(url?.searchParams.keys() ?? [])]).toEqual(['api_key']);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('numbers an unmatched line by its place in the whole list, matched lines counted', async () => {
    answerWith({
      body: { references: [UNMATCHED, MATCHED, MATCHED_BY_DOI, UNMATCHED, MATCHED, UNMATCHED] },
    });
    const list = await read();
    expect(list.unmatched.map((line) => line.position)).toEqual([1, 4, 6]);
    expect(list.unmatched[0]).toEqual({
      position: 1,
      raw_reference_string: 'Suber. 2008. Gratis and libre open access',
      raw_doi: null,
    });
    expect(list.printedLines).toBe(6);
  });

  it('counts a work two lines link to once', async () => {
    answerWith({ body: { references: [MATCHED, MATCHED, MATCHED_BY_DOI, UNMATCHED] } });
    expect((await read()).linkedWorks).toBe(2);
  });

  it('keeps a null text or DOI of an unmatched line null', async () => {
    answerWith({
      body: {
        references: [
          { raw_reference_string: null, raw_doi: 'https://doi.org/10.1000/xyz', work_id: null },
        ],
      },
    });
    expect((await read()).unmatched).toEqual([
      { position: 1, raw_reference_string: null, raw_doi: 'https://doi.org/10.1000/xyz' },
    ]);
  });

  it('cleans the text of a line as it does every other text OpenAlex sends', async () => {
    answerWith({
      body: {
        references: [{ ...UNMATCHED, raw_reference_string: 'Smith &amp; Jones. <i>Kelp</i>' }],
      },
    });
    expect((await read()).unmatched[0]?.raw_reference_string).toBe('Smith & Jones. Kelp');
  });

  it('counts no printed line in a list of inherited links alone', async () => {
    // As W4396468098 answers: 23,554 lines, each with a work and neither text nor DOI.
    const link = (n: number) => ({
      raw_reference_string: null,
      raw_doi: null,
      work_id: `https://openalex.org/W${n}`,
    });
    answerWith({ body: { references: [link(1), link(2), link(3)] } });
    expect(await read()).toEqual({ linkedWorks: 3, printedLines: 0, unmatched: [] });
  });

  it('reads a work with no reference list as an empty one', async () => {
    answerWith({ body: { references: [] } });
    expect(await read('W1995875735')).toEqual({ linkedWorks: 0, printedLines: 0, unmatched: [] });
  });

  it.each([
    ['no list', { references: null }],
    ['a line that does not say whether it was matched', { references: [{ raw_doi: null }] }],
    ['another shape', []],
  ])('fails an answer that holds %s', async (_label, body) => {
    answerWith({ body });
    await expect(read()).rejects.toMatchObject({
      message: 'OpenAlex answered with a reference list this server cannot read.',
      data: { reason: 'upstream_unavailable', path: '/works/W2741809807/references' },
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('sends a dropped or cut answer again', async () => {
    vi.useFakeTimers();
    answerWith(
      { body: '{"references": [{"raw_refer' },
      { body: { error: 'busy' }, status: 503 },
      { body: { references: [UNMATCHED] } },
    );
    const reading = read();
    await vi.runAllTimersAsync();
    expect((await reading).unmatched).toHaveLength(1);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  });

  it('fails as entity_not_found for an ID OpenAlex holds no work under', async () => {
    answerWith({
      body: { error: 'Not Found', message: 'Work W9999999999 not found' },
      status: 404,
    });
    await expect(read('W9999999999')).rejects.toMatchObject({
      message: 'Work W9999999999 not found',
      data: { reason: 'entity_not_found' },
    });
  });

  it('sends nothing once the call has no time left', async () => {
    await expect(read('W2741809807', { deadlineMs: 0 })).rejects.toMatchObject({
      data: { reason: 'upstream_timeout' },
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('ends when its own signal does', async () => {
    const other = new AbortController();
    vi.mocked(globalThis.fetch).mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const reading = readReferenceList(new OpenAlexClient(), 'W1', createMockContext(), {
      ...DEADLINE,
      signal: other.signal,
    });
    const settled = expect(reading).rejects.toThrow();
    other.abort();
    await settled;
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('readReviews (gh #197)', () => {
  const read = (options: { deadlineMs: number } = DEADLINE) =>
    readReviews(new OpenAlexClient(), 'W2045435533', createMockContext(), options);
  const review = (n: number) => ({
    origin: `https://openalex.org/W${n}`,
    target: 'https://openalex.org/W2045435533',
    link_type: 'https://openalex.org/link-types/review',
  });
  const page = (numbers: number[], meta: object = {}) => ({
    body: {
      meta: { count: numbers.length, page: null, per_page: 200, next_cursor: null, ...meta },
      results: numbers.map(review),
    },
  });

  it('names the works at the near end of each review link to the work', async () => {
    // The four reviews of W2045435533, as OpenAlex sends them (live, 2026-12-29).
    answerWith(page([4244523272, 4233084407, 4237451325, 4247503312]));
    expect(await read()).toEqual({
      timedOut: false,
      workIds: ['W4244523272', 'W4233084407', 'W4237451325', 'W4247503312'],
    });
    const [url] = sentUrls();
    expect(url?.pathname).toBe('/links');
    expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
      api_key: 'test-key',
      filter: 'target:W2045435533,link_type:review',
      per_page: '200',
      cursor: '*',
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('returns no works for a work with no review link', async () => {
    answerWith(page([]));
    expect(await read()).toEqual({ timedOut: false, workIds: [] });
  });

  it('walks every page, past an exactly full last one, and names each work once', async () => {
    const numbers = Array.from({ length: 400 }, (_, i) => i + 1);
    answerWith(
      page(numbers.slice(0, 200), { count: 400, next_cursor: 'c2' }),
      page([200, ...numbers.slice(201)], { count: 400, next_cursor: 'c3' }),
      page([], { count: 400 }),
    );
    const { workIds } = await read();
    expect(workIds).toHaveLength(399);
    expect(new Set(workIds).size).toBe(399);
    expect(sentUrls().map((url) => url.searchParams.get('cursor'))).toEqual(['*', 'c2', 'c3']);
  });

  it('stops at an empty page that still names a next one', async () => {
    answerWith(page([1], { next_cursor: 'c2' }), page([], { next_cursor: 'c2' }));
    expect((await read()).workIds).toEqual(['W1']);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the first page', { timed_out: true }, {}],
    ['a later page', {}, { timed_out: true }],
  ])('says the lookup was stopped when OpenAlex stopped %s', async (_label, first, second) => {
    answerWith(page([1], { next_cursor: 'c2', ...first }), page([2], second));
    expect(await read()).toEqual({ timedOut: true, workIds: ['W1', 'W2'] });
  });

  it('shares one deadline across the pages', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(globalThis.fetch).mockImplementation(() => {
      vi.setSystemTime(Date.now() + 30_000);
      return Promise.resolve(Response.json(page([1], { next_cursor: 'next' }).body));
    });
    await expect(read({ deadlineMs: 50_000 })).rejects.toMatchObject({
      data: { reason: 'upstream_timeout', path: '/links' },
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no list', { meta: { next_cursor: null } }],
    [
      'a link from something other than a work',
      { meta: { next_cursor: null }, results: [{ origin: 'https://openalex.org/A1' }] },
    ],
  ])('fails an answer that holds %s', async (_label, body) => {
    answerWith({ body });
    await expect(read()).rejects.toMatchObject({
      message: 'OpenAlex answered with review links this server cannot read.',
      data: { reason: 'upstream_unavailable', path: '/links' },
    });
  });
});
