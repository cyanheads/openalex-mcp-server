/**
 * @fileoverview Shared seam for optional enum tool inputs (`order`, `corpus`, `search_mode`,
 * `entity_type`): accepts exact `""` from form-based MCP clients as unset while
 * OPENALEX_BLANK_OPTIONAL_ENUM allows it, keeping the advertised JSON Schema identical to the
 * canonical `z.enum(...)` in both `io: 'input'` and `io: 'output'` modes, and logging/counting
 * each blank value unwrapped in the handler.
 * @module mcp-server/tools/optional-enum
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';

type OptionalEnumTool =
  | 'openalex_analyze_trends'
  | 'openalex_search_entities'
  | 'openalex_resolve_name'
  | 'openalex_get_citation_graph';

type OptionalEnumField = 'order' | 'corpus' | 'search_mode' | 'entity_type';

const blankOptionalEnums = createCounter(
  'openalex.optional_enum.blanks',
  'Blank optional enum inputs read as unset',
  '{blank}',
);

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
  ctx.log.info(`Read blank optional enum ${field} as unset`, { tool, field });
  blankOptionalEnums.add(1, {
    [ATTR_MCP_TOOL_NAME]: tool,
    'openalex.optional_enum.field': field,
  });
  return defaultValue;
}
