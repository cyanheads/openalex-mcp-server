/**
 * @fileoverview Server-specific configuration for OpenAlex API access.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  apiKey: z
    .string()
    .default('')
    .describe(
      'OpenAlex account API key, sent upstream as api_key= — optional but required for keyed rate/budget under usage-based pricing (free from https://openalex.org/settings/api; omit for anonymous access)',
    ),
  mailto: z
    .string()
    .default('')
    .describe(
      'Optional email sent upstream as mailto= to identify yourself to OpenAlex (the "polite pool"); a courtesy identifier, separate from and not a substitute for the API key',
    ),
  baseUrl: z
    .url({ protocol: /^https?$/ })
    .default('https://api.openalex.org')
    .describe('OpenAlex API base URL'),
  filterStringInput: z
    .stringbool()
    .default(true)
    .describe('Accept unambiguous native filter strings on openalex_search_entities'),
  clampPerPage: z
    .stringbool()
    .default(true)
    .describe(
      'Clamp oversized count inputs (per_page, semantic per_page, sample, slice.limit) to their caps with a notice; false rejects them',
    ),
  filterRecordRepair: z
    .stringbool()
    .default(true)
    .describe(
      'Accept boolean and number values, nested objects, and quoted keys in the filters record of every filter-taking tool, with a notice; false requires string values under dotted keys',
    ),
  selectStringInput: z
    .stringbool()
    .default(true)
    .describe(
      'Accept a comma-separated select string on openalex_search_entities and openalex_get_citation_graph, with a notice; false requires an array',
    ),
  blankOptionalEnum: z
    .stringbool()
    .default(true)
    .describe(
      'Read an empty string ("") sent by form clients for any optional input, not only an enum, as unset; false rejects it on inputs that do not accept one',
    ),
  referenceCheck: z
    .stringbool()
    .default(true)
    .describe(
      'Offer openalex_check_references, which bills the API key $0.001 a reference; false leaves it out, as a missing API key does',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

const ReferenceCheckGateSchema = z.object({
  apiKey: ServerConfigSchema.shape.apiKey,
  referenceCheck: ServerConfigSchema.shape.referenceCheck.catch(false),
});

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiKey: 'OPENALEX_API_KEY',
    mailto: 'OPENALEX_MAILTO',
    baseUrl: 'OPENALEX_BASE_URL',
    filterStringInput: 'OPENALEX_FILTER_STRING_INPUT',
    clampPerPage: 'OPENALEX_CLAMP_PER_PAGE',
    filterRecordRepair: 'OPENALEX_FILTER_RECORD_REPAIR',
    selectStringInput: 'OPENALEX_SELECT_STRING_INPUT',
    blankOptionalEnum: 'OPENALEX_BLANK_OPTIONAL_ENUM',
    referenceCheck: 'OPENALEX_REFERENCE_CHECK',
  });
  return _config;
}

/**
 * Whether this server can offer `openalex_check_references`: OpenAlex answers it only with a key,
 * and the switch must be on. Read while definitions load, before `createApp()` can report a bad
 * setting, so it parses these two alone and takes an invalid switch as off; `getServerConfig()`
 * then refuses that value in `setup()`.
 */
export function referenceCheckGate(): { keyed: boolean; switchedOn: boolean } {
  const { apiKey, referenceCheck } = parseEnvConfig(ReferenceCheckGateSchema, {
    apiKey: 'OPENALEX_API_KEY',
    referenceCheck: 'OPENALEX_REFERENCE_CHECK',
  });
  return { keyed: apiKey !== '', switchedOn: referenceCheck };
}
