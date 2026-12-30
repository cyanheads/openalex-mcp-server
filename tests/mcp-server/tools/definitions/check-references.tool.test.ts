/**
 * @fileoverview Tests for openalex_check_references. Every call runs the real service and client
 * over a stubbed `fetch` that answers with results captured from OpenAlex.
 * @module mcp-server/tools/definitions/check-references.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { checkReferencesTool } from '@/mcp-server/tools/definitions/check-references.tool.js';
import { initOpenAlexService } from '@/services/openalex/openalex-service.js';
import { nodeTypes, nonAutolinks, renderedText } from '../../../helpers/markdown.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';
import { quotedNotice, textOf } from '../../../helpers/tool-result.js';

/** The tool is offered only with a key, and a keyless server's budget advice differs. */
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({ apiKey: 'test-key', mailto: '', baseUrl: 'https://api.openalex.org' }),
  referenceCheckGate: () => ({ keyed: true, switchedOn: true }),
}));

const DEEP_LEARNING = {
  id: 'https://openalex.org/W2919115771',
  doi: 'https://doi.org/10.1038/nature14539',
  title: 'Deep learning',
  publication_year: 2015,
  authors: ['Yann LeCun', 'Yoshua Bengio', 'Geoffrey E. Hinton'],
  source: 'Nature',
  is_retracted: false,
  is_pulled: false,
};
const WAKEFIELD = {
  id: 'https://openalex.org/W2117847125',
  doi: 'https://doi.org/10.1016/s0140-6736(97)11096-0',
  title: 'RETRACTED: Ileal-lymphoid-nodular hyperplasia, non-specific colitis',
  publication_year: 1998,
  authors: ['Andrew J. Wakefield', 'Simon H Murch'],
  source: 'The Lancet',
  is_retracted: true,
  is_pulled: true,
};
const CRISPR = {
  id: 'https://openalex.org/W2050480410',
  doi: 'https://doi.org/10.1126/science.1258096',
  title: 'The new frontier of genome engineering with CRISPR-Cas9',
  publication_year: 2014,
  authors: ['Jennifer A. Doudna', 'Emmanuelle Charpentier'],
  source: 'Science',
  is_retracted: false,
  is_pulled: false,
};

const WRONG_YEAR =
  'LeCun Y, Bengio Y, Hinton G. Deep learning. Nature 2019;521:436-444. https://doi.org/10.1038/nature14539';
const WRONG_PMID =
  'Doudna JA, Charpentier E. The new frontier of genome engineering with CRISPR-Cas9. Science 2014;346:1258096. PMID: 9500320';

/** Results OpenAlex sent for these references (live, 2026-12-29), author lists shortened. */
const CAPTURED: Record<string, Record<string, unknown>> = {
  [WRONG_YEAR]: {
    status: 'found',
    matched_on: 'identifier',
    match_probability: 0.59,
    work_id: DEEP_LEARNING.id,
    work: DEEP_LEARNING,
    differences: ['year'],
    identifiers: [
      {
        type: 'doi',
        value: '10.1038/nature14539',
        status: 'match',
        work_id: DEEP_LEARNING.id,
        work: DEEP_LEARNING,
      },
    ],
    text_searched: false,
    note: "The year printed is 2019, this work's is 2015.",
  },
  [WRONG_PMID]: {
    status: 'found',
    matched_on: 'text',
    match_probability: 1,
    work_id: CRISPR.id,
    work: CRISPR,
    differences: [],
    identifiers: [
      {
        type: 'pmid',
        value: '9500320',
        status: 'mismatch',
        work_id: WAKEFIELD.id,
        work: WAKEFIELD,
      },
    ],
    text_searched: true,
    note: 'The printed PMID 9500320 belongs to a different work.',
  },
  abc: {
    status: 'uncertain',
    matched_on: null,
    match_probability: null,
    work_id: null,
    work: null,
    differences: [],
    identifiers: [],
    text_searched: true,
    note: 'OpenAlex has works like this one, but there is too little to go on to say whether one of them is it.',
  },
  '10.1038/nature14539': {
    status: 'found',
    matched_on: 'identifier',
    match_probability: null,
    work_id: DEEP_LEARNING.id,
    work: DEEP_LEARNING,
    differences: [],
    identifiers: [
      {
        type: 'doi',
        value: '10.1038/nature14539',
        status: 'not_compared',
        work_id: DEEP_LEARNING.id,
        work: DEEP_LEARNING,
      },
    ],
    text_searched: false,
  },
};

type Output = z.infer<typeof checkReferencesTool.output> & {
  budget?: { costUsd: number };
  notice?: string;
};

type UpstreamResult = Record<string, unknown> & { status?: unknown };

/** Answer a list as OpenAlex does: captured results where there is one, else a miss. */
function answerList(references: string[], failing: ReadonlySet<string> = new Set()): Response {
  const results = references.map(
    (reference): UpstreamResult => ({
      raw_reference_string: reference,
      ...(failing.has(reference)
        ? { status: 'error' }
        : (CAPTURED[reference] ?? {
            ...CAPTURED.abc,
            status: 'not_found',
            note: 'Not found in OpenAlex.',
          })),
    }),
  );
  const count = (status: string) => results.filter((result) => result.status === status).length;
  const charged = references.length - count('error');
  return new Response(
    JSON.stringify({
      meta: {
        count: results.length,
        found: count('found'),
        uncertain: count('uncertain'),
        not_found: count('not_found'),
        error: count('error'),
        identifier_mismatches: references.includes(WRONG_PMID) ? 1 : 0,
        text_searches: 1,
        cost_usd: charged / 1000,
      },
      results,
    }),
    {
      status: 200,
      headers: {
        'x-ratelimit-cost-usd': String(charged / 1000),
        'x-ratelimit-remaining-usd': '0.7065',
        'x-ratelimit-reset': '77540',
      },
    },
  );
}

const sentLists = (): string[][] =>
  vi
    .mocked(globalThis.fetch)
    .mock.calls.map(([, init]) => JSON.parse(String(init?.body)).references);

const check = (references: string[]) => runToolContract(checkReferencesTool, { references });

/** Run a check that succeeds, returning both surfaces. */
async function checked(references: string[]) {
  const result = await check(references);
  expect(result.isError, textOf(result)).toBeFalsy();
  return { output: result.structuredContent as unknown as Output, text: textOf(result) };
}

/** Run a check that fails, waiting out every timer, and return the error and its text. */
async function failed(references: string[]) {
  const pending = check(references);
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.isError).toBe(true);
  const { error } = result.structuredContent as {
    error: { code: number; message: string; data: Record<string, unknown> };
  };
  return { error, text: textOf(result) };
}

/** The content lines of one numbered result, up to the next blank line. */
function resultLines(text: string, position: number): string {
  const start = text.indexOf(`**${position}. `);
  expect(start).toBeGreaterThan(-1);
  return text.slice(start).split('\n\n')[0] as string;
}

const filler = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `Reference number ${from + i}`);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: unknown, init?: RequestInit) =>
      answerList(JSON.parse(String(init?.body)).references),
    ),
  );
  initOpenAlexService();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('openalex_check_references results', () => {
  it('reports a wrong year on a found work whose DOI matches', async () => {
    const { output, text } = await checked([WRONG_YEAR]);

    expect(output.results).toEqual([
      {
        position: 1,
        raw_reference_string: WRONG_YEAR,
        status: 'found',
        matched_on: 'identifier',
        match_probability: 0.59,
        work_id: DEEP_LEARNING.id,
        work: DEEP_LEARNING,
        differences: ['year'],
        identifiers: [
          {
            type: 'doi',
            value: '10.1038/nature14539',
            status: 'match',
            work_id: DEEP_LEARNING.id,
            work: DEEP_LEARNING,
          },
        ],
        note: "The year printed is 2019, this work's is 2015.",
      },
    ]);
    expect(output.next_position).toBeNull();
    expect(output).not.toHaveProperty('unchecked');
    expect(output).not.toHaveProperty('notice');
    expect(output.budget).toMatchObject({ costUsd: 0.001 });
    expect(resultLines(text, 1).split('\n')).toEqual([
      `**1. found** — ${WRONG_YEAR}`,
      '- Matched on: identifier | probability: 0.59',
      '- Work: **Deep learning** (2015) | Yann LeCun; Yoshua Bengio; Geoffrey E. Hinton | Nature | https://doi.org/10.1038/nature14539 | https://openalex.org/W2919115771 | retracted: false | pulled: false',
      '- Differences: year',
      '- Identifier doi 10.1038/nature14539: **match** | work: the work above',
      "- Note: The year printed is 2019, this work's is 2015.",
    ]);
    expect(text).toContain('**Budget:** $0.0010 this call');
  });

  it('shows the retracted paper a mismatched PMID belongs to', async () => {
    const { output, text } = await checked([WRONG_PMID]);

    expect(output.meta.identifier_mismatches).toBe(1);
    expect(text).toContain(
      '**1 checked** — found: 1 | uncertain: 0 | not_found: 0 | error: 0 | identifier mismatches: 1',
    );
    expect(output.results[0]).toMatchObject({
      status: 'found',
      work: { is_retracted: false },
      identifiers: [
        {
          status: 'mismatch',
          work_id: WAKEFIELD.id,
          work: { is_retracted: true, is_pulled: true },
        },
      ],
    });
    const lines = resultLines(text, 1).split('\n');
    expect(lines.find((line) => line.startsWith('- Work:'))).toContain('retracted: false');
    expect(lines.find((line) => line.startsWith('- Identifier pmid 9500320'))).toBe(
      '- Identifier pmid 9500320: **mismatch** | work: **RETRACTED: Ileal-lymphoid-nodular hyperplasia, non-specific colitis** (1998) | Andrew J. Wakefield; Simon H Murch | The Lancet | https://doi.org/10.1016/s0140-6736(97)11096-0 | https://openalex.org/W2117847125 | retracted: true | pulled: true',
    );
  });

  it('renders an uncertain result that has no candidate', async () => {
    const { output, text } = await checked(['abc']);

    expect(output.results[0]).toMatchObject({
      status: 'uncertain',
      matched_on: null,
      match_probability: null,
      work_id: null,
      work: null,
    });
    expect(resultLines(text, 1).split('\n').slice(0, 5)).toEqual([
      '**1. uncertain** — abc',
      '- Matched on: nothing | probability: none',
      '- Work: none',
      '- Differences: nothing to compare',
      '- Identifiers: none printed',
    ]);
  });

  it('gives a bare DOI no probability, and no note where OpenAlex sent none', async () => {
    const { output, text } = await checked(['10.1038/nature14539', 'abc']);

    expect(output.results[0]).toMatchObject({
      status: 'found',
      match_probability: null,
      identifiers: [{ status: 'not_compared' }],
    });
    expect(output.results[0]).not.toHaveProperty('note');
    expect(resultLines(text, 1)).toContain('**not_compared**');
    expect(resultLines(text, 1)).not.toContain('Note:');
    expect(output.results[1]?.note).toMatch(/too little to go on/);
    expect(resultLines(text, 2)).toContain('- Note: OpenAlex has works like this one');
  });

  it('renders a work OpenAlex holds almost nothing about', async () => {
    const reference = 'An untitled note';
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      const answer = (await answerList([reference]).json()) as { results: UpstreamResult[] };
      answer.results[0] = {
        ...answer.results[0],
        status: 'uncertain',
        work_id: 'https://openalex.org/W1',
        work: {
          id: 'https://openalex.org/W1',
          doi: null,
          title: null,
          publication_year: null,
          authors: [],
          source: null,
          is_retracted: false,
          is_pulled: false,
        },
      };
      return Response.json(answer);
    });

    const { output, text } = await checked([reference]);

    expect(output.results[0]?.work).toMatchObject({ title: null, authors: [], source: null });
    expect(output).not.toHaveProperty('budget');
    expect(text).toContain(
      '- Work: **(untitled)** (year unknown) | no authors listed | no source | no DOI | https://openalex.org/W1 | retracted: false | pulled: false',
    );
  });

  it('returns the reference as given, and shows it as text rather than Markdown', async () => {
    const reference =
      '# Roe J. **Bold** [click](https://evil.example) <img src=x> `code`\n- 1. A_title_ | 2020\\';
    const { output, text } = await checked([reference]);

    expect(output.results[0]?.raw_reference_string).toBe(reference);
    const shown = resultLines(text, 1);
    expect(nonAutolinks(shown)).toEqual([]);
    expect(nodeTypes(shown)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(html|image|heading|inlineCode)$/)]),
    );
    expect(renderedText(shown)).toContain(reference);
  });
});

describe('openalex_check_references list handling', () => {
  it('sends 100 of 103 references in one request and says where to go on', async () => {
    const references = filler(1, 103);
    references[1] = '   ';
    references[2] = 'x'.repeat(1001);

    const { output, text } = await checked(references);

    expect(sentLists()).toEqual([[references[0], ...references.slice(3, 102)]]);
    expect(output.results).toHaveLength(100);
    expect(output.results.map(({ position }) => position)).toEqual([
      1,
      ...Array.from({ length: 99 }, (_, i) => i + 4),
    ]);
    expect(output.unchecked).toEqual([
      { position: 2, reason: 'blank' },
      { position: 3, reason: 'too_long' },
    ]);
    expect(output.next_position).toBe(103);
    expect(output.budget?.costUsd).toBe(0.1);
    expect(output.notice).toContain('Left out 2 references');
    expect(output.notice).toContain('Send the rest, from position 103 on, in another call.');
    expect(text).toContain('**Not sent:** 2 (blank), 3 (too_long)');
    expect(text).toContain('**Next position:** 103');
    expect(quotedNotice(text).quoted).toContain('from position 103 on');
  });

  /** One bad reference makes OpenAlex refuse the whole list. */
  it.each([
    ['ab', 'too_short'],
    [' ab ', 'too_short'],
    ['\u00a0\ufeff\n', 'blank'],
    ['', 'blank'],
    ['x'.repeat(1001), 'too_long'],
    ['😀'.repeat(501), 'too_long'],
  ])('leaves out %j as %s', async (reference, reason) => {
    const { output } = await checked([reference, 'abc']);
    expect(sentLists()).toEqual([['abc']]);
    expect(output.unchecked).toEqual([{ position: 1, reason }]);
    expect(output.results[0]?.position).toBe(2);
  });

  it.each([
    ['3 characters', 'abc', 'abc'],
    ['1,000 characters', 'x'.repeat(1000), 'x'.repeat(1000)],
    ['500 emoji', '😀'.repeat(500), '😀'.repeat(500)],
    ['1,000 inside whitespace', `\n  ${'x'.repeat(1000)}   `, 'x'.repeat(1000)],
    ['a line break inside', ' Roe J.\n  A title. ', 'Roe J.\n  A title.'],
  ])('sends %s', async (_label, given, sent) => {
    const { output } = await checked([given]);
    expect(sentLists()).toEqual([[sent]]);
    expect(output.results[0]?.raw_reference_string).toBe(sent);
    expect(output).not.toHaveProperty('unchecked');
  });

  it('has no next position when only unusable references follow the hundredth', async () => {
    const { output, text } = await checked([...filler(1, 100), '', 'ab']);
    expect(output.results).toHaveLength(100);
    expect(output.unchecked).toEqual([
      { position: 101, reason: 'blank' },
      { position: 102, reason: 'too_short' },
    ]);
    expect(output.next_position).toBeNull();
    expect(output.notice).not.toContain('Send the rest');
    expect(text).toContain('**Next position:** none');
  });

  it('accounts for every reference once when a list is walked by next_position', async () => {
    const references = filler(1, 1000).map((reference, i) => (i % 7 === 3 ? '' : reference));
    const seen: number[] = [];
    let offset = 0;
    for (let calls = 0; calls < 20; calls++) {
      const { output } = await checked(references.slice(offset));
      seen.push(
        ...output.results.map(({ position }) => position + offset),
        ...(output.unchecked ?? []).map(({ position }) => position + offset),
      );
      if (output.next_position === null) break;
      offset += output.next_position - 1;
    }
    expect(seen.sort((a, b) => a - b)).toEqual(references.map((_, i) => i + 1));
    expect(sentLists().map((list) => list.length)).toEqual([
      100, 100, 100, 100, 100, 100, 100, 100, 57,
    ]);
  });

  it('sends a repeated reference each time it is given', async () => {
    const { output } = await checked(['abc', 'abc']);
    expect(sentLists()).toEqual([['abc', 'abc']]);
    expect(output.results.map(({ position }) => position)).toEqual([1, 2]);
  });

  it('names the references OpenAlex could not check, by their position in the list given', async () => {
    const failing = new Set(['Reference number 2', 'Reference number 5']);
    vi.mocked(globalThis.fetch).mockImplementation(async (_input, init) =>
      answerList(JSON.parse(String(init?.body)).references, failing),
    );
    const references = filler(1, 6);
    references[2] = '';

    const { output, text } = await checked(references);

    expect(output.meta.error).toBe(2);
    expect(
      output.results.filter(({ status }) => status === 'error').map((r) => r.position),
    ).toEqual([2, 5]);
    expect(output.notice).toContain(
      'could not check the references at positions 2 and 5 and did not charge for them, so sending them again is safe',
    );
    expect(quotedNotice(text).quoted).toContain('positions 2 and 5');
    expect(output.budget?.costUsd).toBe(0.003);
  });

  it('fails a list with nothing usable before any request', async () => {
    const { error, text } = await failed(['', '  ', 'ab', 'x'.repeat(1001)]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message:
        'No reference in the list can be checked: 2 blank, 1 too short, and 1 too long. OpenAlex takes 3 to 1,000 characters each.',
      data: { reason: 'no_checkable_reference' },
    });
    expect(text).toMatch(/Recovery: Pass each reference as its own string/);
  });

  it.each([
    ['an empty list', []],
    ['more than 1,000 references', filler(1, 1001)],
  ])('rejects %s', async (_label, references) => {
    const { error } = await failed(references);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

describe('openalex_check_references failures', () => {
  const refuse = (status: number, body: Record<string, unknown>, headers = {}) =>
    vi
      .mocked(globalThis.fetch)
      .mockImplementation(async () =>
        Response.json({ error: 'Refused', message: 'Refused.', ...body }, { status, headers }),
      );

  it('says a lost answer may have been charged, and that sending it again may be too', async () => {
    vi.mocked(globalThis.fetch).mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const { error, text } = await failed(['abc']);
    expect(sentLists()).toHaveLength(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: expect.stringContaining('within 90 seconds'),
      data: { reason: 'check_outcome_unknown', retryable: false },
    });
    expect(text).toMatch(/Recovery: Sending the list again may be charged again/);
  });

  it('names the charge of an answer it could not read', async () => {
    const whole = await answerList(['abc']).text();
    vi.mocked(globalThis.fetch).mockImplementation(
      async () => new Response(whole.slice(0, -40), { headers: answerList(['abc']).headers }),
    );
    const { error, text } = await failed(['abc']);
    expect(sentLists()).toHaveLength(1);
    expect(error.data).toMatchObject({
      reason: 'check_outcome_unknown',
      retryable: false,
      costUsd: 0.001,
    });
    expect(text).toContain('It charged $0.001 for this list.');
  });

  it.each([
    [
      429,
      { reason: 'reference_check' },
      45,
      'rate_limited',
      true,
      /same list again, one list at a/,
    ],
    [429, { reason: 'daily_budget' }, 40_000, 'upstream_budget_exhausted', false, /shorter list/],
    [429, { reason: 'insufficient_credits' }, 5, 'upstream_budget_exhausted', false, /shorter/],
    [503, { reason: 'unavailable' }, 45, 'upstream_unavailable', true, /Wait .* retryAfter/],
  ] as const)(
    'fails HTTP %i %j after one request, uncharged and with its wait',
    async (status, body, retryAfter, reason, retryable, recovery) => {
      refuse(status, body, { 'Retry-After': String(retryAfter) });
      const { error, text } = await failed(['abc']);
      expect(sentLists()).toHaveLength(1);
      expect(error.data).toMatchObject({ reason, retryable, retryAfter });
      expect(text).toMatch(/Recovery: Nothing was charged\./);
      expect(text).toMatch(recovery);
    },
  );

  it.each([
    [400, 'upstream_invalid_params_other'],
    [401, 'upstream_unauthorized'],
    [403, 'upstream_forbidden'],
    [413, 'request_too_long'],
    [504, 'upstream_timeout'],
  ])('fails HTTP %i under a reason its contract declares', async (status, reason) => {
    refuse(status, {});
    const { error, text } = await failed(['abc']);
    const declared = checkReferencesTool.errors?.find((entry) => entry.reason === reason);
    expect(error.data).toMatchObject({ reason, recovery: { hint: declared?.recovery } });
    expect(error.code).toBe(declared?.code);
    expect(text).toContain(declared?.recovery);
  });
});

describe('openalex_check_references logging', () => {
  /** A reference is the caller's unpublished text; the log gets counts. */
  it.each<[string, () => Promise<Response>, string]>([
    ['a checked list', async () => answerList(['Zanzibar 1999 quokka']), 'References checked'],
    [
      'a throttled list',
      async () => Response.json({ reason: 'reference_check' }, { status: 429 }),
      'Retry 1/2',
    ],
  ])('keeps the reference out of the log for %s', async (_label, respond, record) => {
    const written: unknown[] = [];
    for (const level of ['debug', 'info', 'notice', 'warning', 'error'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        written.push(args);
      });
    }
    vi.mocked(globalThis.fetch).mockImplementation(respond);

    const pending = check(['Zanzibar 1999 quokka', '']);
    await vi.runAllTimersAsync();
    await pending;

    const log = JSON.stringify(written);
    expect(log).toContain(record);
    expect(log).not.toMatch(/zanzibar|quokka/i);
  });
});
