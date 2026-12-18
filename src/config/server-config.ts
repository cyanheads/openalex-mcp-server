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
  apiKeys: z
    .string()
    .default('')
    .describe(
      'Further OpenAlex API keys, separated by commas, semicolons or blanks, used in order after OPENALEX_API_KEY: a request whose key has spent its daily budget, or is refused, goes out again with the next key',
    ),
  apiKeysFile: z
    .string()
    .default('')
    .describe(
      'Path to a text file of further OpenAlex API keys, one per line (# starts a comment), used after OPENALEX_API_KEY and OPENALEX_API_KEYS',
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
      'Read an empty string ("") sent by form clients for an optional enum input as unset; false rejects it as an invalid option',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    apiKey: 'OPENALEX_API_KEY',
    apiKeys: 'OPENALEX_API_KEYS',
    apiKeysFile: 'OPENALEX_API_KEYS_FILE',
    mailto: 'OPENALEX_MAILTO',
    baseUrl: 'OPENALEX_BASE_URL',
    filterStringInput: 'OPENALEX_FILTER_STRING_INPUT',
    clampPerPage: 'OPENALEX_CLAMP_PER_PAGE',
    filterRecordRepair: 'OPENALEX_FILTER_RECORD_REPAIR',
    selectStringInput: 'OPENALEX_SELECT_STRING_INPUT',
    blankOptionalEnum: 'OPENALEX_BLANK_OPTIONAL_ENUM',
  });
  return _config;
}
