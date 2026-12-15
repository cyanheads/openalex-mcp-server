/**
 * @fileoverview Shared seam for optional enum inputs — tool inputs (`order`, `corpus`,
 * `search_mode`, `entity_type`) and the `scope` prompt argument: accepts exact `""` from
 * form-based MCP clients as unset while OPENALEX_BLANK_OPTIONAL_ENUM allows it, keeping the
 * advertised JSON Schema identical to the canonical `z.enum(...)` in both `io: 'input'` and
 * `io: 'output'` modes, and logging/counting each blank value where the handler or prompt
 * unwraps it.
 * @module mcp-server/tools/optional-enum
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  ATTR_MCP_TOOL_NAME,
  createCounter,
  logger,
  requestContextService,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';

type OptionalEnumTool =
  | 'openalex_analyze_trends'
  | 'openalex_search_entities'
  | 'openalex_resolve_name'
  | 'openalex_get_citation_graph';

type OptionalEnumField = 'order' | 'corpus' | 'search_mode' | 'entity_type';

type OptionalEnumPrompt = 'openalex_literature_review';

type OptionalEnumArgument = 'scope';

/** The framework's own key for a prompt name, which `@cyanheads/mcp-ts-core/utils` leaves out. */
const ATTR_MCP_PROMPT_NAME = 'mcp.prompt.name';

const blankOptionalEnums = createCounter(
  'openalex.optional_enum.blanks',
  'Blank optional enum inputs read as unset',
  '{blank}',
);

/** Record one blank: an `info` line through `logInfo` and one count, under the same names. */
function recordBlank(
  source: { tool: OptionalEnumTool } | { prompt: OptionalEnumPrompt },
  field: OptionalEnumField | OptionalEnumArgument,
  logInfo: (message: string, data: Record<string, string>) => void,
): void {
  logInfo(`Read blank optional enum ${field} as unset`, { ...source, field });
  blankOptionalEnums.add(1, {
    ...('tool' in source
      ? { [ATTR_MCP_TOOL_NAME]: source.tool }
      : { [ATTR_MCP_PROMPT_NAME]: source.prompt }),
    'openalex.optional_enum.field': field,
  });
}

/**
 * Schema for an optional enum input that accepts exact `""` as unset while
 * `OPENALEX_BLANK_OPTIONAL_ENUM` is enabled (the default).
 *
 * The inner `z.union([canonical, z.literal('')])` keeps `""` distinct from an omitted or
 * framework-deleted `null` value so the handler logs and counts only explicit blanks, while
 * `.meta({ ...projection, anyOf: undefined })` projects the canonical `z.enum` JSON Schema
 * unchanged. When a default is provided, `.default(defaultValue)` sits inside `z.preprocess` so
 * Zod 4 preserves `"default"` in `z.toJSONSchema(..., { io: 'input' })`.
 */
export function optionalEnum<const T extends string>(
  values: readonly [T, ...T[]],
): z.ZodPreprocess<z.ZodOptional<z.ZodUnion<[z.ZodEnum<{ [K in T]: K }>, z.ZodLiteral<''>]>>>;
export function optionalEnum<const T extends string>(
  values: readonly [T, ...T[]],
  defaultValue: NoInfer<T>,
): z.ZodPreprocess<z.ZodDefault<z.ZodUnion<[z.ZodEnum<{ [K in T]: K }>, z.ZodLiteral<''>]>>>;
export function optionalEnum<const T extends string>(
  values: readonly [T, ...T[]],
  defaultValue?: T,
) {
  const canonical = z.enum(values);
  const { $schema: _schema, ...projection } = z.toJSONSchema(canonical, { io: 'input' });
  const union = z.union([canonical, z.literal('')]);
  const target = defaultValue !== undefined ? union.default(defaultValue) : union.optional();
  return z
    .preprocess((raw, ctx) => {
      if (raw === undefined) return;
      if (raw === '' && getServerConfig().blankOptionalEnum) return '';
      const parsed = canonical.safeParse(raw);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) ctx.addIssue({ ...issue });
        return z.NEVER;
      }
      return parsed.data;
    }, target)
    .meta({ ...projection, anyOf: undefined });
}

/**
 * Unwrap a parsed optional enum in a tool handler: when exact `""` arrived, log one `ctx.log.info`
 * record and increment `openalex.optional_enum.blanks` with bounded tool/field attributes, returning
 * `undefined` (or `defaultValue`). Omitted fields and framework-deleted `null` values never hit the
 * blank branch.
 */
export function unwrapOptionalEnum<T extends string>(
  value: T | '' | undefined,
  tool: OptionalEnumTool,
  field: OptionalEnumField,
  ctx: Context,
): T | undefined;
export function unwrapOptionalEnum<T extends string>(
  value: T | '',
  tool: OptionalEnumTool,
  field: OptionalEnumField,
  ctx: Context,
  defaultValue: T,
): T;
export function unwrapOptionalEnum<T extends string>(
  value: T | '' | undefined,
  tool: OptionalEnumTool,
  field: OptionalEnumField,
  ctx: Context,
  defaultValue?: T,
): T | undefined {
  if (value !== '') return value;
  recordBlank({ tool }, field, (message, data) => ctx.log.info(message, data));
  return defaultValue;
}

/**
 * Unwrap a parsed optional enum argument in a prompt's `generate()`: exact `""` is recorded as
 * `unwrapOptionalEnum` records a tool's, naming the prompt, and returns `undefined`. `generate()`
 * gets no `ctx`, so the line goes to the process `logger` alone, under a `requestId` of its own.
 */
export function unwrapOptionalPromptEnum<T extends string>(
  value: T | '' | undefined,
  prompt: OptionalEnumPrompt,
  argument: OptionalEnumArgument,
): T | undefined {
  if (value !== '') return value;
  recordBlank({ prompt }, argument, (message, data) =>
    logger.info(message, requestContextService.createRequestContext({ additionalContext: data })),
  );
  return;
}
