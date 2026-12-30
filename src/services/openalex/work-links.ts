/**
 * @fileoverview What OpenAlex holds about a work's links that no works filter reaches: its printed
 * reference list, line by line (`/works/{id}/references`), and the works that review it (`/links`).
 * @module services/openalex/work-links
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

import { countdown, type OpenAlexClient } from './openalex-client.js';
import { normalizeProviderText } from './provider-text.js';
import { OPENALEX_ID_PREFIX, OPENALEX_WORK_URL } from './types.js';

export interface WorkLinksRequestOptions {
  /** What is left of the tool call's deadline, across every attempt. */
  deadlineMs: number;
  /** Ends the request when the one beside it has already failed the call. */
  signal?: AbortSignal;
}

const ReferenceListSchema = z.object({
  references: z.array(
    z.object({
      raw_reference_string: z.string().nullable(),
      raw_doi: z.string().nullable(),
      work_id: z.string().nullable(),
    }),
  ),
});

/** A line of a reference list that OpenAlex matched to no work. */
export interface UnmatchedReference {
  /** Its 1-based line in the whole list, matched lines counted. */
  position: number;
  raw_doi: string | null;
  raw_reference_string: string | null;
}

/** A work's whole reference list, as far as its unmatched lines need it. */
export interface ReferenceList {
  /**
   * The distinct works its lines link to. `referenced_works` holds the same ones but stops at 5,000,
   * where this has no limit.
   */
  linkedWorks: number;
  /**
   * The lines with text or a DOI. A list can hold links alone, inherited from Microsoft Academic
   * Graph with no printed line, and such a list says nothing of what went unmatched.
   */
  printedLines: number;
  unmatched: UnmatchedReference[];
}

/**
 * Read a work's reference list. Free, and one answer whatever its length: the endpoint has no paging
 * and ignores `select`. `workId` is the resolved `W…` ID, the one form it takes.
 */
export async function readReferenceList(
  client: OpenAlexClient,
  workId: string,
  ctx: Context,
  options: WorkLinksRequestOptions,
): Promise<ReferenceList> {
  const path = `/works/${workId}/references`;
  const answer = ReferenceListSchema.safeParse(await client.request(path, {}, ctx, options));
  if (!answer.success) {
    throw serviceUnavailable(
      'OpenAlex answered with a reference list this server cannot read.',
      { path, reason: 'upstream_unavailable' },
      { cause: answer.error },
    );
  }

  const linked = new Set<string>();
  const unmatched: UnmatchedReference[] = [];
  let printedLines = 0;
  for (const [index, line] of answer.data.references.entries()) {
    const { raw_doi, raw_reference_string, work_id } = line;
    if (raw_reference_string !== null || raw_doi !== null) printedLines++;
    if (work_id !== null) {
      linked.add(work_id);
      continue;
    }
    unmatched.push({
      position: index + 1,
      raw_reference_string:
        raw_reference_string === null ? null : normalizeProviderText(raw_reference_string),
      raw_doi,
    });
  }
  return { linkedWorks: linked.size, printedLines, unmatched };
}

/** Most links OpenAlex puts on one page. The most-reviewed work has 171 (live, 2026-12-29). */
const LINKS_PER_PAGE = 200;

const ReviewLinksSchema = z.object({
  meta: z.object({
    next_cursor: z.string().nullable(),
    timed_out: z.boolean().optional(),
  }),
  results: z.array(z.object({ origin: z.string().regex(OPENALEX_WORK_URL) })),
});

/** The works that review one work. */
export interface WorkReviews {
  /** OpenAlex stopped the lookup early, so there can be more. */
  timedOut: boolean;
  /** Bare `W…` IDs, in the order OpenAlex stores the links. */
  workIds: string[];
}

/**
 * Read which works review a work, billed as a list request for each 200. No works filter selects
 * them. The links count works of every corpus, pulled ones and components included, whatever view a
 * list of them then takes.
 */
export async function readReviews(
  client: OpenAlexClient,
  workId: string,
  ctx: Context,
  { deadlineMs, signal }: WorkLinksRequestOptions,
): Promise<WorkReviews> {
  const timeLeft = countdown(deadlineMs);
  const workIds = new Set<string>();
  let timedOut = false;
  let cursor: string | null = '*';
  while (cursor !== null) {
    const answer = ReviewLinksSchema.safeParse(
      await client.request(
        '/links',
        {
          filter: `target:${workId},link_type:review`,
          per_page: String(LINKS_PER_PAGE),
          cursor,
        },
        ctx,
        { deadlineMs: timeLeft(), ...(signal && { signal }) },
      ),
    );
    if (!answer.success) {
      throw serviceUnavailable(
        'OpenAlex answered with review links this server cannot read.',
        { path: '/links', reason: 'upstream_unavailable' },
        { cause: answer.error },
      );
    }
    const { meta, results } = answer.data;
    for (const { origin } of results) workIds.add(origin.slice(OPENALEX_ID_PREFIX.length));
    timedOut ||= meta.timed_out === true;
    cursor = results.length === 0 ? null : meta.next_cursor;
  }
  return { timedOut, workIds: [...workIds] };
}
