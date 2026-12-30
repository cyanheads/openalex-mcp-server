/**
 * @fileoverview Tests for the partial-result seam (gh #186): the `meta.timed_out` output field, its
 * text line, and the notice that takes the place of every notice assuming a complete page.
 * @module mcp-server/tools/partial-result.test
 */

import { describe, expect, it } from 'vitest';
import {
  type PartialRequest,
  partialResultNotice,
  TIMED_OUT_LINE,
  timedOutOutputSchema,
} from '@/mcp-server/tools/partial-result.js';
import { nonAutolinks, renderedText } from '../../helpers/markdown.js';

const RECORDS_LEAD =
  'OpenAlex stopped this query after 5 seconds, so the count and the records are partial: they hold only what it had found by then and can differ on the next call. A null `next_cursor` or a short page is not the end of the matches.';
const GROUPS_LEAD =
  'OpenAlex stopped this query after 5 seconds, so the count, the groups, and every statistic are partial: groups can be missing, and the figures and order of those shown can differ on the next call. A null `next_cursor` or a short page does not mean that every group was returned.';
const SPLIT = 'A long `OR` list can also be split into separate calls and their records combined.';

const works = (request: Partial<PartialRequest> = {}): string =>
  partialResultNotice({ entityType: 'works', holds: 'records', ...request });

describe('timedOutOutputSchema (gh #186)', () => {
  it('takes true or nothing, never false', () => {
    expect(timedOutOutputSchema.safeParse(true).success).toBe(true);
    expect(timedOutOutputSchema.safeParse(undefined).success).toBe(true);
    for (const value of [false, null, 'true', 1]) {
      expect(timedOutOutputSchema.safeParse(value).success, String(value)).toBe(false);
    }
  });
});

describe('partialResultNotice (gh #186)', () => {
  describe('advice fits what the caller sent', () => {
    it.each<[string, Partial<PartialRequest>, string]>([
      ['no search at all', {}, 'To let OpenAlex finish, narrow the request with `filters`.'],
      [
        'filters that search nothing',
        { filters: { publication_year: '2024', cites: 'W2626778328' } },
        'To let OpenAlex finish, narrow the request with `filters`.',
      ],
      [
        // `*` and `?` outside a search filter are not wildcards.
        'a wildcard character in a filter that searches nothing',
        { filters: { doi: 'https://doi.org/10.1000/a?b=*' } },
        'To let OpenAlex finish, narrow the request with `filters`.',
      ],
      [
        'a full-text filter with wildcards',
        { filters: { 'fulltext.search.exact': '"publ* hous*"', cites: 'W2626778328' } },
        'To let OpenAlex finish, use fewer wildcards, or search titles and abstracts only, with a `title_and_abstract.search.exact` filter in place of `fulltext.search.exact`; a heavy search can need both.',
      ],
      [
        'the older name of the full-text filter',
        { filters: { 'default.search.exact': 'hous?' } },
        'To let OpenAlex finish, use fewer wildcards, or search titles and abstracts only, with a `title_and_abstract.search.exact` filter in place of `default.search.exact`; a heavy search can need both.',
      ],
      [
        'an exact query with wildcards',
        { query: 'machin* learn*', searchMode: 'exact' },
        'To let OpenAlex finish, use fewer wildcards, or search titles and abstracts only, with a `title_and_abstract.search.exact` filter in place of `query`; a heavy search can need both.',
      ],
      [
        'a stemmed query',
        { query: 'public housing', searchMode: 'keyword' },
        'To let OpenAlex finish, search titles and abstracts only, with a `title_and_abstract.search` filter in place of `query`, or narrow the request with `filters`.',
      ],
      [
        'an exact query without wildcards',
        { query: 'public housing', searchMode: 'exact' },
        'To let OpenAlex finish, search titles and abstracts only, with a `title_and_abstract.search.exact` filter in place of `query`, or narrow the request with `filters`.',
      ],
      [
        'a query beside a full-text filter',
        { query: 'health', filters: { 'fulltext.search': 'housing' } },
        'To let OpenAlex finish, search titles and abstracts only, with a `title_and_abstract.search` filter in place of `query` and `fulltext.search`, or narrow the request with `filters`.',
      ],
      [
        'a title-and-abstract search with wildcards, already scoped',
        { filters: { 'title_and_abstract.search.exact': '"publ* hous*"' } },
        'To let OpenAlex finish, use fewer wildcards.',
      ],
      [
        'a title-and-abstract search without wildcards',
        { filters: { 'title_and_abstract.search': 'public housing' } },
        'To let OpenAlex finish, narrow the request with `filters`.',
      ],
      [
        // An embedded query is not matched word by word, so its `?` is no wildcard.
        'a semantic query',
        { query: 'does public housing improve health?', searchMode: 'semantic' },
        'To let OpenAlex finish, narrow the request with `filters`.',
      ],
    ])('%s', (_label, request, advice) => {
      expect(works(request)).toBe(`${RECORDS_LEAD} ${advice}`);
    });

    it('never names a title-and-abstract filter on an entity type that has none', () => {
      const notice = partialResultNotice({
        entityType: 'authors',
        holds: 'records',
        query: 'smith',
        filters: { 'default.search': 'smi*' },
      });
      expect(notice).toBe(`${RECORDS_LEAD} To let OpenAlex finish, use fewer wildcards.`);
    });
  });

  describe('splitting an OR list', () => {
    const filters = { 'title_and_abstract.search.exact': '"publ* hous*" OR "soci* hous*"' };

    it('is offered where separate calls combine into one set of records', () => {
      expect(works({ filters })).toBe(
        `${RECORDS_LEAD} To let OpenAlex finish, use fewer wildcards. ${SPLIT}`,
      );
    });

    it('is not offered for group counts or a sample, which do not combine', () => {
      expect(works({ filters, holds: 'groups' })).toBe(
        `${GROUPS_LEAD} To let OpenAlex finish, use fewer wildcards.`,
      );
      expect(works({ filters, sample: { seeded: false, stopped: undefined } })).toBe(
        `${RECORDS_LEAD} To let OpenAlex finish, use fewer wildcards.`,
      );
    });

    it.each(['orchard housing', 'housing or health', 'FLOOR HOUSING'])(
      'is not offered for a text with no OR operator: %s',
      (query) => {
        expect(works({ query })).not.toContain('split');
      },
    );
  });

  describe('a sample, whose draw and count are separate requests', () => {
    const ADVICE = 'To let OpenAlex finish, narrow the request with `filters`.';
    const SEED = 'A `seed` does not fix a draw that was stopped, so its pages can repeat records.';
    const DRAW =
      "OpenAlex stopped this sample's draw after 5 seconds, so its records are partial: they come only from the matches it had found by then and can differ on the next call. The count is complete.";
    const COUNT =
      'OpenAlex stopped counting the matches after 5 seconds, so the count is partial and can differ on the next call. The sample itself was drawn from every match.';

    it.each<[string, NonNullable<PartialRequest['sample']>, string]>([
      ['both stopped', { seeded: false, stopped: undefined }, RECORDS_LEAD],
      ['both stopped, seeded', { seeded: true, stopped: undefined }, `${RECORDS_LEAD} ${SEED}`],
      ['the draw alone', { seeded: false, stopped: 'draw' }, DRAW],
      ['the draw alone, seeded', { seeded: true, stopped: 'draw' }, `${DRAW} ${SEED}`],
      ['the count alone', { seeded: false, stopped: 'count' }, COUNT],
      // A finished draw is fixed by its seed, so nothing is said against it.
      ['the count alone, seeded', { seeded: true, stopped: 'count' }, COUNT],
    ])('%s', (_label, sample, lead) => {
      expect(works({ sample })).toBe(`${lead} ${ADVICE}`);
    });
  });

  it('echoes no caller text, only the names of the inputs it advises on', () => {
    const marker = 'zzmarker](https://evil.example)';
    const notice = works({
      query: `${marker} OR hous*`,
      searchMode: 'exact',
      filters: { [`${marker}.search`]: `${marker} hous*`, 'fulltext.search.exact': marker },
    });
    expect(notice).not.toContain('zzmarker');
    expect(notice).toContain('in place of `query` and `fulltext.search.exact`');
  });
});

describe('TIMED_OUT_LINE (gh #186)', () => {
  it('renders as the text it says, with no accidental Markdown', () => {
    expect(renderedText(TIMED_OUT_LINE)).toBe(
      'Timed out: true — OpenAlex stopped this query after 5 seconds, so this answer is partial.',
    );
    expect(nonAutolinks(TIMED_OUT_LINE)).toEqual([]);
  });
});
