/**
 * @fileoverview Merged-away OpenAlex IDs (gh #155). OpenAlex answers a merged-away ID with the
 * record it was merged into. A list response names each one in `meta.merged_ids`, which the list
 * tools carry as `mergedIdsOutputSchema` and render with `renderMergedIds`; a singleton response
 * says nothing, so `idMerge` compares the ID asked for with the one returned.
 * @module mcp-server/tools/merged-ids
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { normalizeId } from '@/services/openalex/openalex-service.js';
import type { MergedId } from '@/services/openalex/types.js';

const OPENALEX_ID_PREFIX = 'https://openalex.org/';

/**
 * A native ID of an entity type the server looks up by ID: one letter, then digits. `V` (a legacy
 * venue ID answered as the `S` source it became) and `C` (concepts, not served) are absent, so
 * neither reads as a merge. Linear on caller-sized text: one class, then one digit run.
 */
const ROUTABLE_NATIVE_ID = /^([AFGIPSTW])(\d+)$/i;

/** Output field for the `meta` of a list or `group_by` page. */
export const mergedIdsOutputSchema = z
  .array(
    z
      .object({
        id: z.string().describe('Merged-away OpenAlex ID a filter named, as an OpenAlex URL.'),
        merge_into_id: z
          .string()
          .describe('OpenAlex ID it was merged into, which the results and counts are for.'),
      })
      .describe('One merged-away ID and the ID OpenAlex answered with in its place.'),
  )
  .optional()
  .describe(
    "Merged-away OpenAlex IDs the filters named, each with the ID OpenAlex merged it into: the results and counts are the surviving entity's. Present only when OpenAlex reports one.",
  );

/** `meta.merged_ids` as one Markdown line, every value escaped as upstream text. */
export function renderMergedIds(mergedIds: readonly MergedId[]): string {
  const pairs = mergedIds.map(
    (pair) => `${escapeMarkdown(pair.id)} merged into ${escapeMarkdown(pair.merge_into_id)}`,
  );
  return `**Merged IDs:** ${pairs.join('; ')}`;
}

/** A requested native ID OpenAlex answered with the record it was merged into. */
export interface IdMerge {
  /** The merged-away ID asked for, upper-case and bare. */
  from: string;
  /** The ID of the record returned in its place. */
  into: string;
}

/**
 * `value` as the upper-case bare native ID it names, leading zeros dropped — OpenAlex answers
 * `W02741809807` as `W2741809807` — or undefined for anything else.
 */
function canonicalNativeId(value: string): string | undefined {
  const [, letter, digits] = ROUTABLE_NATIVE_ID.exec(value) ?? [];
  if (letter === undefined || digits === undefined) return;
  const number = Number(digits);
  return `${letter.toUpperCase()}${Number.isSafeInteger(number) ? number : digits}`;
}

/**
 * The merge a singleton response reveals: `requested`, in any spelling the by-ID lookup reads a
 * native ID in (bare, lower-case, or an OpenAlex URL), names an entity, and `returnedId` — the
 * record's `id` — has the same letter and another number. A DOI, PMID, PMCID, ORCID, ROR, ISSN,
 * arXiv ID, keyword, or legacy `V…` ID is never a merge, nor is a returned keyword record.
 */
export function idMerge(requested: string, returnedId: string): IdMerge | undefined {
  const from = canonicalNativeId(normalizeId(requested));
  const into = canonicalNativeId(
    returnedId.startsWith(OPENALEX_ID_PREFIX)
      ? returnedId.slice(OPENALEX_ID_PREFIX.length)
      : returnedId,
  );
  if (from === undefined || into === undefined) return;
  return from !== into && from.charAt(0) === into.charAt(0) ? { from, into } : undefined;
}

/** The notice for a singleton lookup answered by the record its ID was merged into. */
export function mergedIdNotice(merge: IdMerge): string {
  return `${merge.from} was merged into ${merge.into}; the record below is ${merge.into}.`;
}
