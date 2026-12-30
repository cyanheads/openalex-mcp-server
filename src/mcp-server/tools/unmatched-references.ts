/**
 * @fileoverview The printed references OpenAlex matched to no work, as
 * `openalex_get_citation_graph` returns them beside a `references` walk: one page of them, its
 * output field and Markdown, and the notices that say what a list leaves out.
 * @module mcp-server/tools/unmatched-references
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import type { ReferenceList } from '@/services/openalex/work-links.js';

/** The most works OpenAlex keeps in one work's `referenced_works`, which a walk of them reads. */
const REFERENCED_WORKS_CAP = 5000;

const unmatchedReferencesSchema = z.object({
  total: z
    .number()
    .describe('Lines of the reference list that OpenAlex matched to no work, across all pages.'),
  printed_total: z
    .number()
    .describe(
      'Lines of the reference list that have text or a DOI, matched ones included. 0 means OpenAlex holds no printed list for the work, so `total` says nothing about what went unmatched.',
    ),
  next_offset: z
    .number()
    .nullable()
    .describe(
      '`unmatched_offset` of the next page of `items`; null at the end. It pages this list alone, and `meta.next_cursor` pages `results` alone.',
    ),
  items: z
    .array(
      z
        .object({
          position: z
            .number()
            .describe('1-based line in the whole reference list, matched lines counted.'),
          raw_reference_string: z
            .string()
            .nullable()
            .describe(
              'The reference as printed, or as its source gave it. null when there is no text.',
            ),
          raw_doi: z
            .string()
            .nullable()
            .describe('The DOI the source gave for the reference. null when it gave none.'),
        })
        .describe('One reference OpenAlex matched to no work.'),
    )
    .describe('This page of the unmatched references, in list order.'),
});

export type UnmatchedReferences = z.infer<typeof unmatchedReferencesSchema>;

/** Output field of a call that set `include_unmatched`. */
export const unmatchedReferencesOutputSchema = unmatchedReferencesSchema
  .optional()
  .describe(
    "The references in seed_id's own reference list that OpenAlex matched to no work, so none of them is in `results` or `meta.count`. Present only with `include_unmatched: true`.",
  );

/** One page of a list's unmatched lines. An offset at or past the end holds none. */
export function pageUnmatched(
  { printedLines, unmatched }: ReferenceList,
  offset: number,
  size: number,
): UnmatchedReferences {
  const end = offset + size;
  return {
    total: unmatched.length,
    printed_total: printedLines,
    next_offset: end < unmatched.length ? end : null,
    items: unmatched.slice(offset, end),
  };
}

/** The same page cut to its first `size` items, continued from where the cut falls. */
export function shortenUnmatched(page: UnmatchedReferences, size: number): UnmatchedReferences {
  const { items, next_offset, total } = page;
  if (size >= items.length) return page;
  const start = (next_offset ?? total) - items.length;
  return { ...page, items: items.slice(0, size), next_offset: start + size };
}

const count = (n: number): string => n.toLocaleString('en-US');

const orDash = (text: string | null): string => (text === null ? '—' : escapeMarkdown(text));

/**
 * The page as Markdown lines, under a heading of its own: it follows the edges, which `cursor`
 * pages and this list's offset does not.
 */
export function renderUnmatched(page: UnmatchedReferences): string[] {
  const { items, next_offset, printed_total, total } = page;
  const next =
    next_offset === null ? 'end of this list' : `next: \`unmatched_offset: ${next_offset}\``;
  return [
    '',
    '## Unmatched references',
    `**${count(total)} unmatched of ${count(printed_total)} printed** — ${count(items.length)} shown — ${next}. These are not edges, and \`cursor\` does not page them.`,
    ...items.map(
      ({ position, raw_doi, raw_reference_string }) =>
        `- **Line ${position}:** ${orDash(raw_reference_string)} — **DOI:** ${orDash(raw_doi)}`,
    ),
  ];
}

/** Why `total: 0` from a work with no printed list is not a clean bibliography. */
export function noPrintedListNotice(
  workId: string,
  { printedLines }: ReferenceList,
): string | undefined {
  return printedLines > 0
    ? undefined
    : `OpenAlex holds no printed reference list for the seed work ${escapeMarkdown(workId)}, so it cannot tell which of its references went unmatched: \`total: 0\` in \`unmatched_references\` does not mean every one was matched.`;
}

/**
 * Why a walk is empty when OpenAlex holds the seed's printed list and matched no line of it. The list
 * shows the seed is the right work, so the advice of any other empty walk, to verify it, is wrong.
 */
export function noneMatchedNotice(
  workId: string,
  { linkedWorks, printedLines }: ReferenceList,
): string | undefined {
  return linkedWorks > 0 || printedLines === 0
    ? undefined
    : `OpenAlex matched none of the ${count(printedLines)} printed references of the seed work ${escapeMarkdown(workId)} to a work, so this walk has no edges. They are in \`unmatched_references\`.`;
}

/**
 * What a `references` walk cannot reach because OpenAlex stops a work's `referenced_works` at 5,000.
 * The reference list has no such limit, so with it in hand the notice gives the number of works it
 * links; without it, a tally at exactly the cap is the only sign.
 */
export function referenceCapNotice(
  workId: string,
  recorded: unknown,
  list?: ReferenceList,
): string | undefined {
  if (typeof recorded !== 'number') return;
  const seed = `the seed work ${escapeMarkdown(workId)}`;
  if (list) {
    if (list.linkedWorks <= recorded) return;
    const cap = recorded === REFERENCED_WORKS_CAP ? ', the most it keeps for one work' : '';
    return `The whole reference list of ${seed} links ${count(list.linkedWorks)} works, but OpenAlex counts ${count(recorded)} as its references (\`referenced_works_count\`)${cap}. The others are missing from this walk and from \`meta.count\`.`;
  }
  return recorded === REFERENCED_WORKS_CAP
    ? `OpenAlex keeps at most ${count(REFERENCED_WORKS_CAP)} references for one work, and ${seed} has that many (\`referenced_works_count\`). Any it has past those are missing from this walk and from \`meta.count\`.`
    : undefined;
}
