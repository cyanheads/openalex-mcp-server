/**
 * @fileoverview Tests for what a page says about OpenAlex's reranker. (gh #194)
 * @module tests/mcp-server/tools/rerank.test
 */

import { describe, expect, it } from 'vitest';
import { renderReranked, rerankNotice } from '@/mcp-server/tools/rerank.js';
import type { EntityRecord } from '@/services/openalex/types.js';
import { nodeTypes, renderedText } from '../../helpers/markdown.js';

/** `scored` records with a score, then `unscored` without one, as a page crossing result 100. */
const records = (scored: number, unscored: number): EntityRecord[] =>
  Array.from({ length: scored + unscored }, (_, index) => ({
    id: `https://openalex.org/W${index + 1}`,
    display_name: `Work ${index + 1}`,
    ...(index < scored && { rerank_score: 0 }),
  }));

const NORMAL_ORDER = 'Its records are in the normal relevance order and carry no `rerank_score`.';

describe('rerankNotice', () => {
  it('is silent when every record was reranked, a score of 0 included', () => {
    expect(rerankNotice({ reranked: true }, records(60, 0))).toBeUndefined();
  });

  it('counts the records past result 100 on a page OpenAlex marks as reranked', () => {
    expect(rerankNotice({ reranked: true }, records(40, 20))).toBe(
      'OpenAlex reranks only the first 100 results of a search, so the records here with no `rerank_score` (20 of 60) were not reranked and follow in the normal relevance order.',
    );
  });

  it('gives both readings of past_window, which OpenAlex also sends for a cursor of a walk without rerank', () => {
    expect(rerankNotice({ reranked: false, rerank_reason: 'past_window' }, records(0, 2))).toBe(
      `OpenAlex did not rerank this page (\`past_window\`): it is past result 100, the last one OpenAlex reranks, or its \`cursor\` came from a page fetched without \`rerank\`. ${NORMAL_ORDER}`,
    );
  });

  it('passes on any other reason as given, its markup read as text', () => {
    const notice = rerankNotice(
      { reranked: false, rerank_reason: '*busy* [x](https://evil.test)' },
      records(0, 2),
    );
    expect(renderedText(notice ?? '')).toBe(
      'OpenAlex did not rerank this page and gave the reason "*busy* [x](https://evil.test)". Its records are in the normal relevance order and carry no rerank_score.',
    );
    expect(nodeTypes(notice ?? '')).not.toContain('emphasis');
  });

  it.each([{ reranked: false }, {}])('says so when OpenAlex gives no reason (%j)', (meta) => {
    expect(rerankNotice(meta, records(0, 2))).toBe(
      `OpenAlex did not mark this page as reranked and gave no reason. ${NORMAL_ORDER}`,
    );
  });
});

describe('renderReranked', () => {
  it.each([
    [{ reranked: true }, '**Reranked:** true'],
    [{ reranked: false }, '**Reranked:** false'],
    [{ reranked: false, rerank_reason: 'past_window' }, 'Reranked: false — past_window'],
  ])('renders %j', (meta, expected) => {
    const line = renderReranked(meta);
    expect(expected.startsWith('**') ? line : renderedText(line)).toBe(expected);
  });
});
