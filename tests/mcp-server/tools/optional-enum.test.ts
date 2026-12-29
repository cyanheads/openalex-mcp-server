/**
 * @fileoverview Tests for the shared optional-enum seam: accepting exact `""` from form clients
 * as unset behind OPENALEX_BLANK_OPTIONAL_ENUM, canonical JSON Schema projection in both `io`
 * modes, logging and OTel counter recording, wrong-type parity with bare `z.enum`, and keeping
 * all six required tool enums rejected on `""`. (gh #162)
 * @module tests/mcp-server/tools/optional-enum
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOCOMPLETE_ENTITY_TYPES, CORPUS_VALUES } from '@/services/openalex/types.js';
import { runToolContract } from '../../helpers/run-tool-contract.js';

const mockConfig = vi.hoisted(() => ({
  apiKey: '',
  baseUrl: 'https://api.openalex.org',
  mailto: '',
  filterStringInput: true,
  clampPerPage: true,
  filterRecordRepair: true,
  selectStringInput: true,
  blankOptionalEnum: true,
}));
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => ({ ...mockConfig }) }));

const blankEnumMetrics = vi.hoisted(() => ({ add: vi.fn() }));
const createdCounters = vi.hoisted(
  () => [] as { name: string; description: string | undefined; unit: string | undefined }[],
);
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    createCounter: (
      name: string,
      ...rest: Parameters<typeof actual.createCounter> extends [string, ...infer Tail]
        ? Tail
        : never
    ) => {
      const [description, unit] = rest;
      createdCounters.push({ name, description, unit });
      return name === 'openalex.optional_enum.blanks'
        ? blankEnumMetrics
        : actual.createCounter(name, ...rest);
    },
  };
});

const { optionalEnum, unwrapOptionalEnum } = await import('@/mcp-server/tools/optional-enum.js');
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
const { literatureReviewPrompt } = await import(
  '@/mcp-server/prompts/definitions/literature-review.prompt.js'
);

const probeOutput = z.object({
  order: z.string().nullable().describe('Unwrapped order.'),
  search_mode: z.string().describe('Unwrapped search_mode.'),
});

let lastLogCalls: MockContextLogger['calls'] = [];

/** Both probes share a tool name so validation error messages compare identically. */
const seamProbe = tool('enum_probe', {
  description: 'Echoes unwrapped optional enum inputs.',
  input: z.object({
    order: optionalEnum(['count', 'key']).describe('Sort order.'),
    search_mode: optionalEnum(['keyword', 'exact', 'semantic'], 'keyword').describe('Search mode.'),
  }),
  output: probeOutput,
  handler(input, ctx) {
    const order = unwrapOptionalEnum(input.order, 'openalex_analyze_trends', 'order', ctx);
    const search_mode = unwrapOptionalEnum(
      input.search_mode,
      'openalex_search_entities',
      'search_mode',
      ctx,
      'keyword',
    );
    lastLogCalls = [...(ctx.log as MockContextLogger).calls];
    return { order: order ?? null, search_mode };
  },
});

const bareProbe = tool('enum_probe', {
  description: 'Echoes bare z.enum inputs.',
  input: z.object({
    order: z.enum(['count', 'key']).optional().describe('Sort order.'),
    search_mode: z
      .enum(['keyword', 'exact', 'semantic'])
      .default('keyword')
      .describe('Search mode.'),
  }),
  output: probeOutput,
  handler(input) {
    return { order: input.order ?? null, search_mode: input.search_mode };
  },
});

const call = (probe: typeof seamProbe | typeof bareProbe, args: Record<string, unknown>) =>
  runToolContract(probe as typeof seamProbe, args as never);

beforeEach(() => {
  vi.clearAllMocks();
  mockConfig.blankOptionalEnum = true;
  lastLogCalls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('optionalEnum seam (gh #162)', () => {
  it('registers the openalex.optional_enum.blanks OTel counter', () => {
    expect(createdCounters).toContainEqual({
      name: 'openalex.optional_enum.blanks',
      description: expect.any(String),
      unit: '{blank}',
    });
  });

  it.each([
    ['omitted', {}, { order: null, search_mode: 'keyword' }],
    ['valid optional enum', { order: 'key' }, { order: 'key', search_mode: 'keyword' }],
    ['valid defaulted enum', { search_mode: 'exact' }, { order: null, search_mode: 'exact' }],
    [
      'framework-deleted null on both',
      { order: null, search_mode: null },
      { order: null, search_mode: 'keyword' },
    ],
  ] as const)(
    'matches bare z.enum for %s with switch on and off, without logging or counting',
    async (_label, args, expected) => {
      for (const enabled of [true, false]) {
        mockConfig.blankOptionalEnum = enabled;
        blankEnumMetrics.add.mockClear();
        const bare = await call(bareProbe, args);
        const seam = await call(seamProbe, args);
        expect(bare.isError).toBeFalsy();
        expect(seam.isError).toBeFalsy();
        expect(seam.structuredContent).toEqual(expected);
        expect(seam.structuredContent).toEqual(bare.structuredContent);
        expect(blankEnumMetrics.add).not.toHaveBeenCalled();
      }
    },
  );

  it('reads exact "" as unset/default when enabled, logging once and incrementing bounded metrics', async () => {
    const result = await call(seamProbe, { order: '', search_mode: '' });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ order: null, search_mode: 'keyword' });
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    expect(lastLogCalls).toEqual([
      {
        level: 'info',
        msg: 'Read blank optional enum order as unset',
        data: { tool: 'openalex_analyze_trends', field: 'order' },
      },
      {
        level: 'info',
        msg: 'Read blank optional enum search_mode as unset',
        data: { tool: 'openalex_search_entities', field: 'search_mode' },
      },
    ]);
    expect(blankEnumMetrics.add).toHaveBeenCalledTimes(2);
    expect(blankEnumMetrics.add).toHaveBeenNthCalledWith(1, 1, {
      'mcp.tool.name': 'openalex_analyze_trends',
      'openalex.optional_enum.field': 'order',
    });
    expect(blankEnumMetrics.add).toHaveBeenNthCalledWith(2, 1, {
      'mcp.tool.name': 'openalex_search_entities',
      'openalex.optional_enum.field': 'search_mode',
    });
  });

  it('does not log or increment metrics when framework deletes null', async () => {
    const result = await call(seamProbe, { order: null, search_mode: null });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ order: null, search_mode: 'keyword' });
    expect(lastLogCalls).toEqual([]);
    expect(blankEnumMetrics.add).not.toHaveBeenCalled();
  });

  it.each([
    ['order: ""', { order: '' }],
    ['search_mode: ""', { search_mode: '' }],
  ] as const)(
    'rejects %s identically to bare z.enum when OPENALEX_BLANK_OPTIONAL_ENUM=false',
    async (_label, args) => {
      mockConfig.blankOptionalEnum = false;
      const bare = await call(bareProbe, args);
      const seam = await call(seamProbe, args);
      expect(bare.isError).toBe(true);
      expect(seam.isError).toBe(true);
      expect(seam.structuredContent).toEqual(bare.structuredContent);
      expect(seam.content).toEqual(bare.content);
      expect(blankEnumMetrics.add).not.toHaveBeenCalled();
    },
  );

  /**
   * Whitespace-only strings, unknown strings, and wrong types (numbers, booleans, arrays, objects)
   * must produce the exact same rejection as a bare `z.enum` — including message, issues, content,
   * and recovery hint (verifying no `Recovery:` drop from `z.preprocess` under mcp-ts-core#851).
   */
  it.each([
    ['spaces on order', { order: '   ' }],
    ['tab on order', { order: '\t' }],
    ['unknown value on order', { order: 'bogus' }],
    ['spaces on search_mode', { search_mode: '   ' }],
    ['tab on search_mode', { search_mode: '\t' }],
    ['unknown value on search_mode', { search_mode: 'bogus' }],
    ['number on order', { order: 123 }],
    ['boolean on order', { order: true }],
    ['array on order', { order: [] }],
    ['object on order', { order: {} }],
    ['number on search_mode', { search_mode: 123 }],
    ['boolean on search_mode', { search_mode: true }],
    ['array on search_mode', { search_mode: [] }],
  ] as const)(
    'rejects %s identically to bare z.enum with switch on and off',
    async (_label, args) => {
      for (const enabled of [true, false]) {
        mockConfig.blankOptionalEnum = enabled;
        const bare = await call(bareProbe, args);
        const seam = await call(seamProbe, args);
        expect(bare.isError).toBe(true);
        expect(seam.isError).toBe(true);
        expect(seam.structuredContent).toEqual(bare.structuredContent);
        expect(seam.content).toEqual(bare.content);
        expect(blankEnumMetrics.add).not.toHaveBeenCalled();
      }
    },
  );

  /**
   * Advertised JSON Schema for all six optional enum fields must stay structurally identical to
   * bare `z.enum(...)` in both `io: 'input'` and `io: 'output'` modes, including `"default":
   * "keyword"` on `search_mode` and top-level `enum` on every field.
   */
  it.each([
    [
      'openalex_analyze_trends',
      'order',
      analyzeTrendsTool.input,
      z.enum(['count', 'key']).optional(),
      false,
    ],
    [
      'openalex_analyze_trends',
      'corpus',
      analyzeTrendsTool.input,
      z.enum(CORPUS_VALUES).optional(),
      false,
    ],
    [
      'openalex_search_entities',
      'search_mode',
      searchEntitiesTool.input,
      z.enum(['keyword', 'exact', 'semantic']).default('keyword'),
      true,
    ],
    [
      'openalex_search_entities',
      'corpus',
      searchEntitiesTool.input,
      z.enum(CORPUS_VALUES).optional(),
      false,
    ],
    [
      'openalex_resolve_name',
      'entity_type',
      resolveNameTool.input,
      z.enum(AUTOCOMPLETE_ENTITY_TYPES).optional(),
      false,
    ],
    [
      'openalex_get_citation_graph',
      'corpus',
      getCitationGraphTool.input,
      z.enum(CORPUS_VALUES).optional(),
      false,
    ],
  ] as const)(
    'advertises the canonical enum JSON Schema for %s.%s in both io modes',
    (_toolName, field, inputSchema, canonical, requiredInOutput) => {
      for (const io of ['input', 'output'] as const) {
        const schema = z.toJSONSchema(inputSchema, { io });
        const { $schema: _schema, ...expected } = z.toJSONSchema(canonical, { io });
        const { description, ...actual } = (schema.properties?.[field] ?? {}) as Record<
          string,
          unknown
        >;
        expect(typeof description).toBe('string');
        expect(actual).toStrictEqual(expected);
        const required = schema.required ?? [];
        if (io === 'input') {
          expect(required).not.toContain(field);
        } else if (requiredInOutput) {
          expect(required).toContain(field);
        } else {
          expect(required).not.toContain(field);
        }
      }
    },
  );

  /** All six required enum inputs across all five tools must keep rejecting `""`. */
  it.each([
    ['openalex_search_entities.entity_type', searchEntitiesTool, { entity_type: '' }],
    [
      'openalex_analyze_trends.entity_type',
      analyzeTrendsTool,
      { entity_type: '', group_by: 'type' },
    ],
    [
      'openalex_analyze_trends.rank_by.stat',
      analyzeTrendsTool,
      { entity_type: 'works', group_by: 'type', rank_by: { field: 'cited_by_count', stat: '' } },
    ],
    [
      'openalex_get_citation_graph.direction',
      getCitationGraphTool,
      { seed_id: 'W2741809807', direction: '' },
    ],
    [
      'openalex_describe_fields.entity_type',
      describeFieldsTool,
      { entity_type: '', context: 'filter' },
    ],
    ['openalex_describe_fields.context', describeFieldsTool, { entity_type: 'works', context: '' }],
  ] as const)(
    'keeps rejecting "" on required enum %s with Invalid option',
    async (_label, definition, args) => {
      const result = await runToolContract(definition as typeof searchEntitiesTool, args as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining('Invalid option'),
          data: { reason: 'invalid_arguments' },
        },
      });
    },
  );
});

/**
 * `prompts/get` hands `generate()` the parsed arguments and no `ctx`, so a blank prompt argument
 * is recorded through the process `logger` — the same message and counter a tool input gets,
 * naming the prompt in place of a tool. (gh #165)
 */
describe('optional enum prompt arguments (gh #165)', () => {
  const promptArgs = literatureReviewPrompt.args!;

  const generate = async (args: Record<string, unknown>) =>
    literatureReviewPrompt.generate(promptArgs.parse({ topic: 'x', ...args }));

  it('logs and counts one blank scope, naming the prompt and no tool', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await generate({ scope: '' });

    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith('Read blank optional enum scope as unset', {
      requestId: expect.any(String),
      timestamp: expect.any(String),
      extra: { prompt: 'openalex_literature_review', field: 'scope' },
    });
    expect(blankEnumMetrics.add).toHaveBeenCalledTimes(1);
    expect(blankEnumMetrics.add).toHaveBeenCalledWith(1, {
      'mcp.prompt.name': 'openalex_literature_review',
      'openalex.optional_enum.field': 'scope',
    });
  });

  it.each([
    ['omitted', {}],
    ['narrow', { scope: 'narrow' }],
    ['broad', { scope: 'broad' }],
  ] as const)('neither logs nor counts scope %s', async (_label, args) => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});

    await generate(args);

    expect(info).not.toHaveBeenCalled();
    expect(blankEnumMetrics.add).not.toHaveBeenCalled();
  });

  it('rejects scope "" when OPENALEX_BLANK_OPTIONAL_ENUM=false', () => {
    mockConfig.blankOptionalEnum = false;
    const parsed = promptArgs.safeParse({ topic: 'x', scope: '' });
    expect(parsed.error?.issues).toMatchObject([
      { path: ['scope'], message: 'Invalid option: expected one of "narrow"|"broad"' },
    ]);
  });

  it('advertises scope as the plain optional enum in both io modes', () => {
    for (const io of ['input', 'output'] as const) {
      const { properties, required } = z.toJSONSchema(promptArgs, { io });
      expect(properties?.scope).toStrictEqual({
        type: 'string',
        enum: ['narrow', 'broad'],
        description:
          '"narrow": focused on specific question. "broad": survey of the field. Defaults to "narrow" if omitted.',
      });
      expect(required).toEqual(['topic']);
    }
  });
});

describe('unwrapOptionalEnum direct behavior', () => {
  it('returns valid values and undefined untouched without logging or counting', () => {
    const ctx = createMockContext() as Context;
    const logSpy = vi.spyOn(ctx.log, 'info');

    expect(unwrapOptionalEnum(undefined, 'openalex_analyze_trends', 'order', ctx)).toBeUndefined();
    expect(unwrapOptionalEnum('key', 'openalex_analyze_trends', 'order', ctx)).toBe('key');
    expect(
      unwrapOptionalEnum('semantic', 'openalex_search_entities', 'search_mode', ctx, 'keyword'),
    ).toBe('semantic');
    expect(logSpy).not.toHaveBeenCalled();
    expect(blankEnumMetrics.add).not.toHaveBeenCalled();
  });
});
