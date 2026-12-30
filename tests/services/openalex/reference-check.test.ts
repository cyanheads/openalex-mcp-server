/**
 * @fileoverview Tests for the reference check: how many requests each failure costs, what the
 * failure says about the charge, and which answers are read. Every request goes through the real
 * `OpenAlexClient` over a stubbed `fetch`.
 * @module services/openalex/reference-check.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { ErrorHandler, logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAlexClient } from '@/services/openalex/openalex-client.js';
import { checkReferences } from '@/services/openalex/reference-check.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ apiKey: 'test-key', mailto: '', baseUrl: 'https://api.openalex.org' }),
}));

const REFERENCE =
  'Smith K, Jones P. Deep learning. Nature 2015;521:436-444. https://doi.org/10.1038/nature14539';

const WORK = {
  id: 'https://openalex.org/W2919115771',
  doi: 'https://doi.org/10.1038/nature14539',
  title: 'Deep learning',
  publication_year: 2015,
  authors: ['Yann LeCun', 'Yoshua Bengio', 'Geoffrey E. Hinton'],
  source: 'Nature',
  is_retracted: false,
  is_pulled: false,
};

/** One result as OpenAlex sends it (live, 2026-12-29), its `text_searched` included. */
const RESULT = {
  raw_reference_string: REFERENCE,
  status: 'uncertain',
  matched_on: 'text',
  match_probability: 0.85,
  work_id: WORK.id,
  work: WORK,
  differences: ['authors'],
  identifiers: [
    {
      type: 'doi',
      value: '10.1038/nature14539',
      status: 'uncertain',
      work_id: WORK.id,
      work: WORK,
    },
  ],
  text_searched: true,
  note: 'None of the authors printed is an author of this work.',
};

const ANSWER = {
  meta: {
    count: 1,
    found: 0,
    uncertain: 1,
    not_found: 0,
    error: 0,
    identifier_mismatches: 0,
    text_searches: 1,
    cost_usd: 0.001,
  },
  results: [RESULT],
};

/** The accounting headers of a billed answer, as OpenAlex sends them. */
const BILLED = {
  'Content-Type': 'application/json',
  'x-ratelimit-cost-usd': '0.001',
  'x-ratelimit-remaining-usd': '0.7165',
  'x-ratelimit-reset': '77556',
};

function billed(body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: 200,
    headers: BILLED,
  });
}

/** The 429 a list gets while another one runs on the account (live, 2026-12-29). */
function throttled(retryAfter = 5, reason = 'reference_check'): Response {
  return refused(429, { reason, retryAfter }, { 'Retry-After': String(retryAfter) });
}

function refused(
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({ error: 'Refused', message: 'Nothing was charged.', ...body }),
    { status, headers: { 'Content-Type': 'application/json', ...headers } },
  );
}

/** Bun puts a transport failure's code on the error, Node on its cause. */
function transportError(code: string, runtime: 'bun' | 'node' = 'bun'): TypeError {
  const coded = Object.assign(new TypeError(`${code}: failed`), { code });
  return runtime === 'bun' ? coded : new TypeError('fetch failed', { cause: coded });
}

/** A 200 whose headers arrive and whose body then ends as `finish` ends the stream. */
function streamed(finish: (controller: ReadableStreamDefaultController) => void): Response {
  const start = new TextEncoder().encode('{"meta":{"count":1,"found":');
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(start);
        finish(controller);
      },
    }),
    { status: 200, headers: BILLED },
  );
}

/** A `fetch` that never answers, and rejects when its signal aborts, as the runtime's does. */
function silent(_input: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });
}

const fetchMock = () => vi.mocked(globalThis.fetch);

/** Check one reference and return the error it fails with, running every timer it waits on. */
async function failure(ctx = createMockContext()): Promise<McpError> {
  const outcome = checkReferences(new OpenAlexClient(), [REFERENCE], ctx).then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.runAllTimersAsync();
  const error = await outcome;
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('checkReferences', () => {
  it('posts the list as one keyed request and returns its results in order', async () => {
    const second = { ...RESULT, raw_reference_string: 'abc' };
    fetchMock().mockResolvedValue(billed({ ...ANSWER, results: [RESULT, second] }));
    const ctx = createMockContext();

    const { meta, results } = await checkReferences(new OpenAlexClient(), [REFERENCE, 'abc'], ctx);

    expect(fetchMock()).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock().mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe('POST');
    expect(input.pathname).toBe('/references/check');
    expect(input.searchParams.get('api_key')).toBe('test-key');
    expect(JSON.parse(String(init.body))).toEqual({ references: [REFERENCE, 'abc'] });
    expect(meta).toEqual({
      count: 1,
      found: 0,
      uncertain: 1,
      not_found: 0,
      error: 0,
      identifier_mismatches: 0,
    });
    expect(results.map((result) => result.raw_reference_string)).toEqual([REFERENCE, 'abc']);
    expect(getEnrichment(ctx).budget).toEqual({
      costUsd: 0.001,
      remainingUsd: 0.7165,
      resetsInSeconds: 77556,
    });
  });

  it('reads an answer with a new field, a new status, and every nullable field null', async () => {
    const bare = {
      ...WORK,
      doi: null,
      title: null,
      publication_year: null,
      authors: [],
      source: null,
      is_paratext: true,
    };
    fetchMock().mockResolvedValue(
      billed({
        ...ANSWER,
        warnings: ['new'],
        results: [
          {
            ...RESULT,
            status: 'superseded',
            matched_on: null,
            match_probability: null,
            work: bare,
            identifiers: [
              { type: 'isbn', value: '978', status: 'not_found', work_id: null, work: null },
            ],
            note: null,
          },
        ],
      }),
    );

    const { results } = await checkReferences(
      new OpenAlexClient(),
      [REFERENCE],
      createMockContext(),
    );

    expect(results[0]).toMatchObject({
      status: 'superseded',
      match_probability: null,
      work: { doi: null, title: null, publication_year: null, source: null },
      identifiers: [{ type: 'isbn', work: null }],
    });
    expect(results[0]?.work).not.toHaveProperty('is_paratext');
  });

  it('reads a result that carries nothing but its status beside a complete one', async () => {
    fetchMock().mockResolvedValue(
      billed({ ...ANSWER, results: [{ raw_reference_string: 'abc', status: 'error' }, RESULT] }),
    );

    const { results } = await checkReferences(
      new OpenAlexClient(),
      ['abc', REFERENCE],
      createMockContext(),
    );

    expect(results[0]).toEqual({
      raw_reference_string: 'abc',
      status: 'error',
      matched_on: null,
      match_probability: null,
      work_id: null,
      work: null,
      differences: [],
      identifiers: [],
    });
    expect(results[1]?.work?.title).toBe('Deep learning');
  });

  it('cleans markup out of titles and names, and leaves the reference and its IDs as sent', async () => {
    const raw = 'Roe J. <i>E. coli</i> &amp; friends. doi:10.1/a&amp;b';
    fetchMock().mockResolvedValue(
      billed({
        ...ANSWER,
        results: [
          {
            ...RESULT,
            raw_reference_string: raw,
            work: {
              ...WORK,
              doi: 'https://doi.org/10.1/a&amp;b',
              title: '<i>E. coli</i> &amp; friends',
              authors: ['J&ouml;rg Roe'],
              source: 'Plants &amp; People',
            },
          },
        ],
      }),
    );

    const { results } = await checkReferences(new OpenAlexClient(), [raw], createMockContext());

    expect(results[0]?.raw_reference_string).toBe(raw);
    expect(results[0]?.work).toMatchObject({
      doi: 'https://doi.org/10.1/a&amp;b',
      title: 'E. coli & friends',
      authors: ['Jörg Roe'],
      source: 'Plants & People',
    });
  });
});

describe('a list OpenAlex may have charged for', () => {
  it.each<[string, () => void, RegExp]>([
    [
      'no answer in time',
      () => fetchMock().mockImplementation(silent),
      /did not finish answering within 90 seconds\. It may have checked and charged/,
    ],
    [
      'a connection dropped before the headers (Bun)',
      () => fetchMock().mockRejectedValue(transportError('ECONNRESET')),
      /connection to OpenAlex failed .* It may have checked and charged/,
    ],
    [
      'a connection dropped before the headers (Node)',
      () => fetchMock().mockRejectedValue(transportError('UND_ERR_SOCKET', 'node')),
      /connection to OpenAlex failed .* It may have checked and charged/,
    ],
  ])('sends one request after %s', async (_label, arrange, message) => {
    arrange();
    const error = await failure();
    expect(fetchMock()).toHaveBeenCalledTimes(1);
    expect(error.data).toMatchObject({ reason: 'check_outcome_unknown' });
    expect(error.data).not.toHaveProperty('costUsd');
    expect(error.message).toMatch(message);
  });

  it.each<[string, (signal: AbortSignal) => Response, RegExp]>([
    [
      'a body that stalls past the limit',
      (signal) =>
        streamed((controller) =>
          signal.addEventListener('abort', () => controller.error(signal.reason)),
        ),
      /did not finish answering within 90 seconds/,
    ],
    [
      'a connection dropped mid-body',
      () => streamed((controller) => controller.error(transportError('ECONNRESET'))),
      /connection to OpenAlex failed before its whole answer arrived/,
    ],
    [
      'a truncated body',
      () => billed(JSON.stringify(ANSWER).slice(0, 300)),
      /returned invalid JSON for \/references\/check\. It/,
    ],
    ['an empty body', () => billed(''), /returned an empty response/],
    [
      'an HTML page',
      () => billed('<!DOCTYPE html><html><body>Busy</body></html>'),
      /returned HTML instead of JSON/,
    ],
    [
      'an answer missing a field',
      () => billed({ ...ANSWER, results: [{ ...RESULT, status: undefined }] }),
      /results this server cannot read/,
    ],
    ['an answer that is not an object', () => billed('[]'), /results this server cannot read/],
    [
      'fewer results than references',
      () => billed({ ...ANSWER, results: [] }),
      /results OpenAlex returned \(0\) is not the number of references sent \(1\)/,
    ],
  ])('sends one request and names the charge after %s', async (_label, respond, message) => {
    fetchMock().mockImplementation(async (_input, init) => respond(init?.signal as AbortSignal));
    const ctx = createMockContext();
    const error = await failure(ctx);
    expect(fetchMock()).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'check_outcome_unknown', costUsd: 0.001 });
    expect(error.message).toMatch(message);
    expect(error.message).toContain('It charged $0.001 for this list.');
    expect(getEnrichment(ctx).budget).toMatchObject({ costUsd: 0.001 });
  });

  /**
   * The record of a failed call holds the error's data and its causes with theirs. An unparseable
   * body is quoted there, and OpenAlex's answer opens with the reference.
   */
  it.each([
    ['cut inside a reference', JSON.stringify(ANSWER).replace('Smith K', '"Smith K')],
    ['truncated', JSON.stringify(ANSWER).slice(0, 300)],
    ['of the wrong shape', JSON.stringify({ ...ANSWER, results: [{ ...RESULT, work: 7 }] })],
  ])('keeps the reference out of the failure record of an answer %s', async (_label, body) => {
    fetchMock().mockImplementation(async () => billed(body));
    const error = await failure();
    const record = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    ErrorHandler.handleError(error, { operation: 'tool:openalex_check_references' });
    expect(record).toHaveBeenCalledTimes(1);
    const written = JSON.stringify(record.mock.calls);
    expect(written).toContain('check_outcome_unknown');
    expect(written).not.toMatch(/Smith|Jones|Deep/);
  });

  it('passes a cancellation on as one, after one request', async () => {
    const controller = new AbortController();
    fetchMock().mockImplementation(silent);
    const ctx = createMockContext({ signal: controller.signal });
    const outcome = checkReferences(new OpenAlexClient(), [REFERENCE], ctx);
    const settled = expect(outcome).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await settled;
    expect(fetchMock()).toHaveBeenCalledTimes(1);
  });

  it('stops waiting to resend when the caller cancels', async () => {
    const controller = new AbortController();
    fetchMock().mockImplementation(async () => throttled(20));
    const ctx = createMockContext({ signal: controller.signal });
    const settled = expect(
      checkReferences(new OpenAlexClient(), [REFERENCE], ctx),
    ).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    await settled;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock()).toHaveBeenCalledTimes(1);
  });
});

describe('a list OpenAlex refused uncharged', () => {
  /** When each request went out, in milliseconds after the first. */
  function sentAt(responses: (() => Response | Promise<Response>)[]): number[] {
    const times: number[] = [];
    const start = Date.now();
    fetchMock().mockImplementation(async () => {
      times.push(Date.now() - start);
      const respond = responses[times.length - 1];
      if (respond === undefined) throw new Error('extra fetch');
      return respond();
    });
    return times;
  }

  it.each([
    ['reference_check', () => throttled(5)],
    ['first_dollar', () => throttled(5, 'first_dollar')],
    ['503', () => refused(503, { reason: 'search_overloaded' }, { 'Retry-After': '5' })],
  ])('sends the same list again after Retry-After on %s', async (_label, respond) => {
    const times = sentAt([respond, () => billed(ANSWER)]);
    const outcome = checkReferences(new OpenAlexClient(), [REFERENCE], createMockContext());
    await vi.runAllTimersAsync();
    expect((await outcome).results).toHaveLength(1);
    expect(times).toEqual([0, 5_000]);
    const bodies = fetchMock().mock.calls.map(([, init]) => init?.body);
    expect(bodies[1]).toBe(bodies[0]);
  });

  it('gives up after two resends', async () => {
    const times = sentAt([() => throttled(5), () => throttled(5), () => throttled(5)]);
    const error = await failure();
    expect(times).toEqual([0, 5_000, 10_000]);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'rate_limited', retryAfter: 5 });
  });

  it.each([
    [30, [0, 30_000, 60_000]],
    [31, [0]],
  ])('on Retry-After: %s sends at %j ms', async (retryAfter, expected) => {
    const respond = () => throttled(retryAfter);
    const times = sentAt([respond, respond, respond]);
    const error = await failure();
    expect(times).toEqual(expected);
    expect(error.data).toMatchObject({ reason: 'rate_limited', retryAfter });
  });

  it('allows the last resend its full 90 seconds', async () => {
    const times = sentAt([
      () => throttled(30),
      () => throttled(30),
      () => new Promise((resolve) => setTimeout(() => resolve(billed(ANSWER)), 89_000)),
    ]);
    const outcome = checkReferences(new OpenAlexClient(), [REFERENCE], createMockContext());
    await vi.runAllTimersAsync();
    expect((await outcome).results).toHaveLength(1);
    expect(times).toEqual([0, 30_000, 60_000]);
  });

  it('does not start again after a refusal that took over a minute', async () => {
    const times = sentAt([
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(refused(503, {}, { 'Retry-After': '1' })), 61_000),
        ),
    ]);
    const error = await failure();
    expect(times).toEqual([0]);
    expect(error.data).toMatchObject({ reason: 'upstream_unavailable', retryAfter: 1 });
  });

  it.each(['insufficient_credits', 'daily_budget'])(
    'sends one request on %s, whatever its wording',
    async (reason) => {
      fetchMock().mockImplementation(async () =>
        refused(429, { reason, message: 'Please slow down.' }, { 'Retry-After': '5' }),
      );
      const error = await failure();
      expect(fetchMock()).toHaveBeenCalledTimes(1);
      expect(error.data).toMatchObject({ reason: 'upstream_budget_exhausted', retryable: false });
    },
  );

  it.each([
    [400, 'upstream_invalid_params_other'],
    [401, 'upstream_unauthorized'],
    [403, 'upstream_forbidden'],
    [500, 'upstream_unavailable'],
    [502, 'upstream_unavailable'],
    [504, 'upstream_timeout'],
  ])('sends one request on HTTP %i, as %s', async (status, reason) => {
    fetchMock().mockImplementation(async () => refused(status, {}));
    const error = await failure();
    expect(fetchMock()).toHaveBeenCalledTimes(1);
    expect(error.data?.reason).toBe(reason);
  });

  it.each([
    ['ECONNREFUSED', 'bun'],
    ['ECONNREFUSED', 'node'],
    ['ENOTFOUND', 'bun'],
    ['ENOTFOUND', 'node'],
    ['EAI_AGAIN', 'node'],
    ['UND_ERR_CONNECT_TIMEOUT', 'node'],
  ] as const)('retries a connection that never opened (%s on %s)', async (code, runtime) => {
    fetchMock().mockImplementation(async () => {
      throw transportError(code, runtime);
    });
    const error = await failure();
    expect(fetchMock()).toHaveBeenCalledTimes(3);
    expect(error.data?.reason).toBe('upstream_unavailable');
    expect(error.message).toContain('Could not reach the OpenAlex API');
  });
});
