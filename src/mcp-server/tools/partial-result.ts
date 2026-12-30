/**
 * @fileoverview Partial OpenAlex answers. OpenAlex stops a list or `group_by` query after 5 seconds
 * and answers HTTP 200 with what it had counted so far, marked `meta.timed_out: true`; a complete
 * answer has no such key. The service carries the flag as `meta.timed_out` (`true` or absent), so a
 * tool tests `result.meta.timed_out`, and on a partial answer puts `partialResultNotice()` in place
 * of every notice that reads the page, its count, or its end as complete.
 * @module mcp-server/tools/partial-result
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  expandsWildcard,
  type SearchedText,
  type SearchTextsRequest,
  searchedTexts,
} from '@/mcp-server/tools/search-texts.js';
import type { SearchResult } from '@/services/openalex/types.js';

/** Output field for the `meta` of a list or `group_by` page. */
export const timedOutOutputSchema = z
  .literal(true)
  .optional()
  .describe(
    'Present only when OpenAlex stopped the query after 5 seconds and answered with what it had found by then: the count and the records or groups are partial and can differ on the next call, and neither a null `next_cursor` nor a short page ends the matches. `notice` says how to let it finish. Absent on a complete answer.',
  );

/** `meta.timed_out` as one Markdown line for `format()`. */
export const TIMED_OUT_LINE =
  '**Timed out:** true — OpenAlex stopped this query after 5 seconds, so this answer is partial.';

/** What the caller sent, as far as the notice's wording and advice depend on it. */
export interface PartialRequest extends SearchTextsRequest {
  /** What the page is made of. */
  holds: 'records' | 'groups';
  /** Set on a random sample, whose draw and count are two requests: which of them was stopped. */
  sample?: { seeded: boolean; stopped: SearchResult['stoppedSampleRequest'] } | undefined;
}

const PARTIAL_RECORDS =
  'OpenAlex stopped this query after 5 seconds, so the count and the records are partial: they hold only what it had found by then and can differ on the next call. A null `next_cursor` or a short page is not the end of the matches.';

const PARTIAL_GROUPS =
  'OpenAlex stopped this query after 5 seconds, so the count, the groups, and every statistic are partial: groups can be missing, and the figures and order of those shown can differ on the next call. A null `next_cursor` or a short page does not mean that every group was returned.';

const PARTIAL_DRAW =
  "OpenAlex stopped this sample's draw after 5 seconds, so its records are partial: they come only from the matches it had found by then and can differ on the next call. The count is complete.";

const PARTIAL_COUNT =
  'OpenAlex stopped counting the matches after 5 seconds, so the count is partial and can differ on the next call. The sample itself was drawn from every match.';

const SEED_NOT_FIXED =
  'A `seed` does not fix a draw that was stopped, so its pages can repeat records.';

const SPLIT_OR_LIST =
  'A long `OR` list can also be split into separate calls and their records combined.';

/**
 * What would let OpenAlex finish this request in time. Narrower `filters` are no advice for a
 * wildcard search: one that ran out of time still did when limited to a single year, and the
 * longest still did over titles and abstracts alone. A search without wildcards, and a `group_by`
 * without a search, each finished several times sooner under a narrower filter (live, 2026-12-29).
 */
function finishAdvice(searches: readonly SearchedText[]): string {
  const wildcards = searches.some(expandsWildcard);
  const fullText = searches.filter((search) => search.fullText);
  if (fullText.length === 0) {
    return wildcards
      ? 'To let OpenAlex finish, use fewer wildcards.'
      : 'To let OpenAlex finish, narrow the request with `filters`.';
  }
  const scoped = fullText.some(({ exact }) => exact)
    ? 'title_and_abstract.search.exact'
    : 'title_and_abstract.search';
  const replaced = fullText.map(({ name }) => `\`${name}\``).join(' and ');
  return wildcards
    ? `To let OpenAlex finish, use fewer wildcards, or search titles and abstracts only, with a \`${scoped}\` filter in place of ${replaced}; a heavy search can need both.`
    : `To let OpenAlex finish, search titles and abstracts only, with a \`${scoped}\` filter in place of ${replaced}, or narrow the request with \`filters\`.`;
}

function partialLead({ holds, sample }: PartialRequest): string {
  if (holds === 'groups') return PARTIAL_GROUPS;
  if (sample?.stopped === 'count') return PARTIAL_COUNT;
  return sample?.stopped === 'draw' ? PARTIAL_DRAW : PARTIAL_RECORDS;
}

/**
 * The notice for a page whose `meta.timed_out` is set: what is partial, that the page's end is not
 * the end of the matches, and what the caller could change in the request they sent. It takes the
 * place of every notice that assumes a complete page; notices about the request or one record stay.
 */
export function partialResultNotice(request: PartialRequest): string {
  const { holds, sample } = request;
  const searches = searchedTexts(request);
  // Separate calls combine into one set of records, but not into group counts or a random sample.
  const splits = holds === 'records' && sample === undefined;
  return [
    partialLead(request),
    sample?.seeded && sample.stopped !== 'count' ? SEED_NOT_FIXED : undefined,
    finishAdvice(searches),
    splits && searches.some(({ text }) => /\bOR\b/.test(text)) ? SPLIT_OR_LIST : undefined,
  ]
    .filter((sentence) => sentence !== undefined)
    .join(' ');
}
