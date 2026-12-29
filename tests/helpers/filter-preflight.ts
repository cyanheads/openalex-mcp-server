/**
 * @fileoverview The `doi_starts_with` prefix-list and Wikidata-ID-count pre-flight failures, shared
 * by the four filter-taking tool suites: the cases, and the assertions on how each surfaces. Also the
 * long Wikidata URL list that goes out with a notice instead.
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

/** `count` Wikidata page URLs joined with `|`, one of the spellings funders and publishers store. */
export const wikidataPages = (count: number): string =>
  Array.from({ length: count }, (_, i) => `https://www.wikidata.org/wiki/Q${i + 1}`).join('|');

/** What a response says of `wikidataPages(26)` on `ids.wikidata`. */
export const STORED_WIKIDATA_LIST_NOTICE =
  '`ids.wikidata` lists too many Wikidata URLs to send each in every spelling OpenAlex stores, so it matches only records stored in the spelling given. A URL read off an OpenAlex record matches that record, but not another that stores the same ID in another spelling. Calls of at most 25 IDs match every spelling.';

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
