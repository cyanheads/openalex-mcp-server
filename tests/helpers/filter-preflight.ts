/**
 * @fileoverview Filter-value cases shared by the four filter-taking tool suites, each with the
 * assertions on how it surfaces: the `doi_starts_with` prefix-list and Wikidata-ID-count pre-flight
 * failures, the long Wikidata URL list and the long bare ROR list that go out with a notice instead,
 * and the collection OpenAlex does not hold.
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
 * Funder filters whose 100 bare RORs fit the 8,190 bytes OpenAlex reads, and whose URLs do not. With
 * `text` short, the URLs fit too.
 */
export const bareRorFilters = (text = 'a'.repeat(4_800)): Record<string, string> => ({
  'ids.ror': Array.from({ length: 100 }, (_, i) => `0abcde${100 + i}`).join('|'),
  'display_name.search': text,
});

/** What a response says of `bareRorFilters()`. */
export const UNMATCHED_ROR_NOTICE =
  '`ids.ror` matches a ROR only as its `https://ror.org/` URL, and with a URL for every bare ROR this request would be longer than OpenAlex accepts, so the bare ones went out as given: they match nothing and, negated, exclude nothing. List fewer RORs, shorten the rest of the request, or list OpenAlex IDs under `openalex`, which take about the room of a bare ROR.';

/** The ID of a collection OpenAlex does not hold. */
export const UNKNOWN_COLLECTION = 'col_AAAAAAAAAA';

/**
 * The response to `url`: `body`, or the 404 OpenAlex answers a filter naming `UNKNOWN_COLLECTION`
 * with, on a list, a group_by, and an autocomplete alike (2026-12-29).
 */
export function answerFor(url: URL, body: unknown): Response {
  return url.searchParams.get('filter')?.includes(UNKNOWN_COLLECTION)
    ? new Response(
        JSON.stringify({
          error: 'Collection not found',
          message: `Collection ${UNKNOWN_COLLECTION} not found.`,
          code: 'collection_not_found',
        }),
        { status: 404 },
      )
    : new Response(JSON.stringify(body), { status: 200 });
}

/**
 * OpenAlex's public collections of countries, each with its ID (`GET /collections?filter=
 * access:public`, 2026-12-29): the twelve a caller is offered in place of an ID that failed.
 */
const PUBLIC_COUNTRY_GROUPS = [
  ['EU27', 'col_LV29j8URoX'],
  ['OECD', 'col_WrLDEu2hj4'],
  ['high income', 'col_2CFt5cQgLh'],
  ['upper-middle income', 'col_UR9CThUB32'],
  ['lower-middle income', 'col_GsJkKYB59g'],
  ['low income', 'col_WXiZS2Kp4u'],
  ['Africa', 'col_9efrGJ3bc9'],
  ['Americas', 'col_2oHXPDj8kP'],
  ['Latin America and the Caribbean', 'col_WzKmMjhM92'],
  ['Asia', 'col_iHPNsaFk5D'],
  ['Europe', 'col_fYwE5vyVuM'],
  ['Oceania', 'col_m5Rvr345BN'],
] as const;

/**
 * Assert that `tool` lists every public country group, each beside its own ID, in the recovery it
 * declares for a value that is no country and for a collection OpenAlex does not hold.
 */
export function expectCountryGroupRecoveries(tool: {
  errors?: readonly { reason: string; recovery: string }[];
}): void {
  for (const reason of ['invalid_country_code', 'collection_not_found']) {
    const recovery = tool.errors?.find((entry) => entry.reason === reason)?.recovery ?? '';
    for (const [name, id] of PUBLIC_COUNTRY_GROUPS) expect(recovery).toContain(`${name} ${id}`);
    expect(recovery.match(/col_\w+/g)).toHaveLength(PUBLIC_COUNTRY_GROUPS.length);
  }
}

/**
 * Assert that `result` failed for `UNKNOWN_COLLECTION` as a filter value to fix, on both surfaces,
 * and never as a missing entity. `readText` reads a result's `content[]` as a client renders it.
 */
export function expectUnknownCollectionFailure<Result extends { isError?: boolean | undefined }>(
  result: Result,
  tool: { errors?: readonly { reason: string }[] },
  readText: (result: Result) => string,
): void {
  expect(result.isError).toBe(true);
  const message = `Collection ${UNKNOWN_COLLECTION} not found.`;
  expect(result).toMatchObject({
    structuredContent: {
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message,
        data: {
          reason: 'collection_not_found',
          recovery: { hint: expect.stringContaining('EU27 col_LV29j8URoX') },
        },
      },
    },
  });
  for (const part of [message, 'collection_not_found', 'EU27 col_LV29j8URoX']) {
    expect(readText(result)).toContain(part);
  }
  expect(readText(result)).not.toContain('entity_not_found');
  expect(tool.errors?.find((entry) => entry.reason === 'collection_not_found')).toMatchObject({
    code: JsonRpcErrorCode.InvalidParams,
    thrownBy: 'service',
  });
}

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
