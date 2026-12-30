/**
 * @fileoverview What the tools tell a caller about searching OpenAlex: which characters are
 * wildcards, where a text too long for `query` goes, and how to shorten a request longer than
 * OpenAlex reads. The refusals run through the real service against the bodies OpenAlex sent on
 * 2026-12-29. (gh #198)
 * @module tests/mcp-server/tools/search-guidance.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeTrendsTool } from '@/mcp-server/tools/definitions/analyze-trends.tool.js';
import { getCitationGraphTool } from '@/mcp-server/tools/definitions/citation-graph.tool.js';
import { describeFieldsTool } from '@/mcp-server/tools/definitions/describe-fields.tool.js';
import { resolveNameTool } from '@/mcp-server/tools/definitions/resolve-name.tool.js';
import { searchEntitiesTool } from '@/mcp-server/tools/definitions/search-entities.tool.js';
import { initOpenAlexService } from '@/services/openalex/openalex-service.js';
import { renderedText } from '../../helpers/markdown.js';
import { runToolContract } from '../../helpers/run-tool-contract.js';
import { textOf } from '../../helpers/tool-result.js';

const TOOLS = [
  searchEntitiesTool,
  analyzeTrendsTool,
  getCitationGraphTool,
  resolveNameTool,
  describeFieldsTool,
];

const TOO_LONG_REQUEST = {
  error: 'Request URL too long',
  message:
    "Your request URL is 11277 bytes, over the 8190-byte limit (roughly 8 KB, mostly the 'filter' value). Send the query as OQL in a POST body, which has no length limit, or split a large Boolean query into smaller chunks and combine the returned IDs client-side. See https://help.openalex.org/api/searching/#large-boolean-queries",
};

const TOO_LONG_QUERY = {
  error: 'Search query too long',
  message:
    'Your search is too long (1592 characters; the limit is 1500). Very long pasted-text or Boolean searches are disproportionately expensive. Get an API key on a paid plan for large searches, or split the text into several shorter requests. See https://openalex.org/pricing',
};

/** Answer every request with `body` under `status`, and return the paths asked for. */
function refuseWith(status: number, body: unknown): string[] {
  const paths: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown) => {
      paths.push(new URL(String(input)).pathname);
      return Promise.resolve(
        new Response(body === undefined ? null : JSON.stringify(body), { status }),
      );
    }),
  );
  return paths;
}

/** The error a failed call returns, and its text as a client renders it. */
function failure(result: Awaited<ReturnType<typeof runToolContract>>) {
  const { error } = result.structuredContent as {
    error: {
      code: number;
      message: string;
      data: { reason: string; recovery: { hint: string }; retryable?: boolean };
    };
  };
  return { ...error, text: renderedText(textOf(result)) };
}

beforeEach(() => {
  initOpenAlexService();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('search guidance (gh #198)', () => {
  it.each(TOOLS)('$name recommends no search filter OpenAlex has renamed', (tool) => {
    const text = JSON.stringify([
      tool.description,
      z.toJSONSchema(tool.input, { io: 'input' }),
      tool.errors,
    ]);
    expect(text).not.toMatch(/default\.search/);
    expect(text).not.toMatch(/raw_affiliation_strings\.search(?!\.exact)/);
    expect(text).not.toContain('filter:search');
  });

  it('says on query and filters what a wildcard needs, and which types take none', () => {
    const { query, filters } = searchEntitiesTool.input.shape;
    expect(query.description).toContain('A title can be pasted as it is');
    expect(query.description).toContain('Topics and keywords take no wildcard');
    expect(filters.description).toContain('`*` and `?` read as they do in `query`');
    expect(filters.description).toContain('Topics and keywords take no wildcard');
  });
});

describe('a query too long for its mode (gh #198)', () => {
  it.each([
    ['keyword', 'fulltext.search'],
    ['semantic', 'Shorten a semantic query'],
  ] as const)('names what to do in %s mode, on both surfaces', async (search_mode, advice) => {
    const paths = refuseWith(400, TOO_LONG_QUERY);
    const result = await runToolContract(searchEntitiesTool, {
      entity_type: 'works',
      search_mode,
      query: 'kelp '.repeat(318),
    });
    const { data, text, message } = failure(result);
    expect(paths).toEqual(['/works']);
    expect(data.reason).toBe('query_too_long');
    expect(message).toContain('the limit is 1500');
    expect(data.recovery.hint).toContain(advice);
    expect(data.recovery.hint).toContain('8,190 bytes');
    expect(text).toContain(`Recovery: ${data.recovery.hint}`);
  });
});

/**
 * OpenAlex's own advice on a request over 8,190 bytes is to send it by POST, which no tool offers,
 * so the server's message gives the two sizes and each tool's recovery says what to split.
 */
describe('a request longer than OpenAlex reads (gh #198)', () => {
  const ids = Array.from({ length: 800 }, (_, i) => `W${2_000_000_000 + i}`).join('|');
  const calls = [
    { tool: searchEntitiesTool, args: { entity_type: 'works', filters: { openalex: ids } } },
    {
      tool: analyzeTrendsTool,
      args: { entity_type: 'works', group_by: 'type', filters: { openalex: ids } },
    },
    {
      tool: resolveNameTool,
      args: { query: 'kelp', entity_type: 'works', filters: { openalex: ids } },
    },
  ] as const;

  it.each(calls)('$tool.name says to split the list', async ({ tool, args }) => {
    const paths = refuseWith(400, TOO_LONG_REQUEST);
    const result = await runToolContract(tool as typeof searchEntitiesTool, args as never);
    const { code, message, data, text } = failure(result);
    expect(paths).toHaveLength(1);
    expect(code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(message).toBe('This request is 11,277 bytes long, over the 8,190 OpenAlex reads.');
    expect(data.reason).toBe('request_too_long');
    expect(data.recovery.hint).toBe(
      tool.errors?.find((entry) => entry.reason === 'request_too_long')?.recovery,
    );
    expect(data.recovery.hint).toMatch(/split/i);
    expect(text).toContain(message);
    expect(text).toContain(`Recovery: ${data.recovery.hint}`);
    expect(text).not.toMatch(/OQL|POST/);
  });

  it('openalex_get_citation_graph says so once its seed is found', async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) => {
        const { pathname } = new URL(String(input));
        paths.push(pathname);
        return Promise.resolve(
          pathname === '/works'
            ? Response.json(TOO_LONG_REQUEST, { status: 400 })
            : Response.json({ id: 'https://openalex.org/W2741809807', display_name: 'OA' }),
        );
      }),
    );
    const result = await runToolContract(getCitationGraphTool, {
      seed_id: 'W2741809807',
      direction: 'citations',
      filters: { openalex: ids },
    });
    const { message, data, text } = failure(result);
    expect(paths).toEqual(['/works/W2741809807', '/works']);
    expect(message).toBe('This request is 11,277 bytes long, over the 8,190 OpenAlex reads.');
    expect(data.reason).toBe('request_too_long');
    expect(data.recovery.hint).toMatch(/split/i);
    expect(text).toContain(`Recovery: ${data.recovery.hint}`);
  });

  /** Past about 64 KB the edge answers before OpenAlex does: HTTP 414 with an empty body. */
  it('reads an empty HTTP 414 as the same refusal, without a size it was not given', async () => {
    const paths = refuseWith(414, undefined);
    const result = await runToolContract(searchEntitiesTool, {
      entity_type: 'works',
      search_mode: 'exact',
      query: 'kelp '.repeat(14_000),
    });
    const { code, message, data } = failure(result);
    expect(paths).toHaveLength(1);
    expect(code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(message).toBe('This request is longer than OpenAlex reads.');
    expect(data.reason).toBe('request_too_long');
    expect(data.recovery.hint).toMatch(/split/i);
  });
});

describe('a wildcard OpenAlex dropped from a search it answered', () => {
  const WORK = { id: 'https://openalex.org/W1', display_name: 'A work', title: 'A work' };
  const NAME_MATCH = {
    id: WORK.id,
    display_name: WORK.display_name,
    entity_type: 'work',
    external_id: null,
    hint: 'A. Author',
    cited_by_count: 1,
    works_count: null,
  };
  const FILTERS = { 'title.search': 'machin* learning health care' };
  const DROPPED = 'OpenAlex read the wildcard in `machin*` as punctuation';

  /** Answer a seed lookup, an autocomplete, a group_by, or a list with what each needs. */
  function answerAll(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) => {
        const url = new URL(String(input));
        const meta = { count: 1, per_page: 25, next_cursor: null };
        const body = url.pathname.startsWith('/works/')
          ? WORK
          : { meta, results: [url.pathname === '/works' ? WORK : NAME_MATCH], group_by: [] };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      }),
    );
  }

  const CALLS = [
    ['openalex_search_entities', searchEntitiesTool, { entity_type: 'works', filters: FILTERS }],
    [
      'openalex_analyze_trends',
      analyzeTrendsTool,
      { entity_type: 'works', group_by: 'type', filters: FILTERS },
    ],
    [
      'openalex_get_citation_graph',
      getCitationGraphTool,
      { seed_id: 'W1', direction: 'citations', filters: FILTERS },
    ],
    [
      'openalex_resolve_name',
      resolveNameTool,
      { entity_type: 'works', query: 'health', filters: FILTERS },
    ],
  ] as const;

  it.each(CALLS)('%s says so on both surfaces', async (_name, tool, input) => {
    answerAll();
    const result = await runToolContract(tool, input);
    expect(result.isError ?? false).toBe(false);
    const { notice } = result.structuredContent as { notice?: string };
    expect(notice).toContain(DROPPED);
    expect(notice).toContain('use the `title.search.exact` filter');
    expect(textOf(result)).toContain(DROPPED);
  });

  it.each(CALLS)('%s says nothing when the exact form expands it', async (_name, tool, input) => {
    answerAll();
    const filters = { 'title.search.exact': FILTERS['title.search'] };
    const result = await runToolContract(tool, { ...input, filters });
    expect(result.isError ?? false).toBe(false);
    expect(textOf(result)).not.toContain('as punctuation');
  });

  it('says so for a keyword query, but not on an `id` lookup, which searches nothing', async () => {
    answerAll();
    const query = 'machin* learning health care';
    const searched = await runToolContract(searchEntitiesTool, { entity_type: 'works', query });
    expect(textOf(searched)).toContain(`${DROPPED}, so \`query\` matched`);
    const looked = await runToolContract(searchEntitiesTool, {
      entity_type: 'works',
      id: 'W1',
      query,
    });
    expect(textOf(looked)).not.toContain('as punctuation');
  });
});
