/**
 * @fileoverview The `doi_starts_with` prefix-list and Wikidata-ID-count pre-flight failures, shared
 * by the four filter-taking tool suites: the cases, and the assertions on how each surfaces.
 * @module tests/helpers/filter-preflight
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { expect } from 'vitest';

interface FilterPreflightCase {
  entityType: 'works' | 'funders';
  filters: Record<string, string>;
  message: string;
  reason: string;
  recovery: string;
}

export const FILTER_PREFLIGHT_CASES: FilterPreflightCase[] = [
  {
    reason: 'doi_prefix_list_in_filter_value',
    filters: { doi_starts_with: '10.1038|10.1126' },
    entityType: 'works',
    message: '"doi_starts_with" takes one DOI prefix',
    recovery: 'Run one call per prefix.',
  },
  {
    reason: 'too_many_wikidata_ids',
    filters: { 'ids.wikidata': Array.from({ length: 26 }, (_, i) => `Q${i + 1}`).join('|') },
    entityType: 'funders',
    message: '"ids.wikidata" lists 26 Wikidata IDs',
    recovery: 'Split the list into calls of at most 25 IDs.',
  },
];

/**
 * Assert that `outcome` failed as `testCase` says before any request, on both surfaces, under a
 * recovery the tool declares as service-thrown. `readText` reads a result's `content[]` as a client
 * renders it.
 */
export function expectFilterPreflightFailure<Result extends { isError?: boolean | undefined }>(
  outcome: { fetchMock: unknown; result: Result },
  tool: { errors?: readonly { reason: string }[] },
  { message, reason, recovery }: FilterPreflightCase,
  readText: (result: Result) => string,
): void {
  const { fetchMock, result } = outcome;
  expect(result.isError).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    structuredContent: {
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining(message),
        data: { reason, recovery: { hint: expect.stringContaining(recovery) } },
      },
    },
  });
  for (const part of [message, reason, recovery]) {
    expect(readText(result)).toContain(part);
  }
  expect(tool.errors?.find((e) => e.reason === reason)).toMatchObject({
    code: JsonRpcErrorCode.ValidationError,
    thrownBy: 'service',
  });
}
