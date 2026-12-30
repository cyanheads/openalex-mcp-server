/**
 * @fileoverview What a page says about OpenAlex's reranker, which reorders the first 100 results of
 * a relevance-sorted works search: the `meta` fields, their line in `content[]`, and the notice
 * naming the records a `rerank` call got back in the normal order.
 * @module mcp-server/tools/rerank
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { RERANK_SCORE_FIELD } from '@/services/openalex/openalex-service.js';
import type { EntityRecord } from '@/services/openalex/types.js';

/** What OpenAlex said about the reranking of a page. */
interface RerankMeta {
  rerank_reason?: string | undefined;
  reranked?: boolean | undefined;
}

/** Output field for `meta`: whether the page's order came from the reranker. */
export const rerankedOutputSchema = z
  .boolean()
  .optional()
  .describe(
    'Whether OpenAlex reranked this page. true: its order came from the reranker, though on a page that crosses result 100 only for the records that carry `rerank_score`. false: its records are in the normal relevance order, for the reason in `rerank_reason`. Present under `rerank`, and when `cursor` continues a reranked walk.',
  );

/** Output field for `meta`: OpenAlex's own word for why it did not rerank the page. */
export const rerankReasonOutputSchema = z
  .string()
  .optional()
  .describe(
    'Why OpenAlex did not rerank this page, as OpenAlex gave it. "past_window": the page is past result 100, or its `cursor` came from a page fetched without `rerank`. Absent when it gave no reason.',
  );

/** `meta.reranked` and its reason as one Markdown line for `format()`. */
export function renderReranked({ reranked, rerank_reason: reason }: RerankMeta): string {
  return `**Reranked:** ${reranked}${reason === undefined ? '' : ` — ${escapeMarkdown(reason)}`}`;
}

/**
 * The notice for a page, asked for with `rerank`, that holds records OpenAlex did not rerank;
 * undefined when it reranked them all. OpenAlex marks a page that crosses result 100 as reranked,
 * and its records past that result carry no score. It answers `past_window` past that result, and
 * also for a cursor from a walk that was not reranked, wherever that cursor stands.
 */
export function rerankNotice(
  { reranked, rerank_reason: reason }: RerankMeta,
  records: readonly EntityRecord[],
): string | undefined {
  if (reranked) {
    const unscored = records.filter(
      (record) => typeof record[RERANK_SCORE_FIELD] !== 'number',
    ).length;
    return unscored === 0
      ? undefined
      : `OpenAlex reranks only the first 100 results of a search, so the records here with no \`rerank_score\` (${unscored} of ${records.length}) were not reranked and follow in the normal relevance order.`;
  }
  const order = 'Its records are in the normal relevance order and carry no `rerank_score`.';
  if (reason === undefined) {
    return `OpenAlex did not mark this page as reranked and gave no reason. ${order}`;
  }
  return reason === 'past_window'
    ? `OpenAlex did not rerank this page (\`past_window\`): it is past result 100, the last one OpenAlex reranks, or its \`cursor\` came from a page fetched without \`rerank\`. ${order}`
    : `OpenAlex did not rerank this page and gave the reason "${escapeMarkdown(reason)}". ${order}`;
}
