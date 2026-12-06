/**
 * @fileoverview Tests for the merged-ID seam (gh #155): `idMerge`, which compares a requested ID
 * with the one a singleton response returned in every spelling the tools accept, and the
 * `meta.merged_ids` output schema and rendering the list tools share.
 * @module mcp-server/tools/merged-ids.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  idMerge,
  mergedIdNotice,
  mergedIdsOutputSchema,
  renderMergedIds,
} from '@/mcp-server/tools/merged-ids.js';
import { nonAutolinks, parseMarkdown, renderedText } from '../../helpers/markdown.js';

const SURVIVOR_URL = 'https://openalex.org/W83951533';

describe('idMerge (gh #155)', () => {
  /** [requested, returned id, merged-away ID, survivor] — every native spelling the tools take. */
  it.each([
    ['W4298487478', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['w4298487478', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['  W4298487478\t', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['https://openalex.org/W4298487478', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['https://openalex.org/works/W4298487478', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['https://api.openalex.org/works/w4298487478', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['openalex.org/W4298487478/', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['https://openalex.org/W4298487478?select=id#top', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['W04298487478', SURVIVOR_URL, 'W4298487478', 'W83951533'],
    ['W4298487478', 'W83951533', 'W4298487478', 'W83951533'],
    ['A5107411446', 'https://openalex.org/A5107863564', 'A5107411446', 'A5107863564'],
    ['S4394735459', 'https://openalex.org/S4210206963', 'S4394735459', 'S4210206963'],
    ['I4387155882', 'https://openalex.org/I241749', 'I4387155882', 'I241749'],
    ['P4310319969', 'https://openalex.org/P4310320595', 'P4310319969', 'P4310320595'],
    ['F4320332161', 'https://openalex.org/F4320306076', 'F4320332161', 'F4320306076'],
    ['T10001', 'https://openalex.org/T10002', 'T10001', 'T10002'],
    ['G417894356', 'https://openalex.org/G417894357', 'G417894356', 'G417894357'],
  ])('%s answered as %s is %s merged into %s', (requested, returned, from, into) => {
    expect(idMerge(requested, returned)).toEqual({ from, into });
  });

  it.each([
    ['the same ID', 'W2741809807', 'https://openalex.org/W2741809807'],
    ['the same ID in lower case', 'w2741809807', 'https://openalex.org/W2741809807'],
    [
      'the same ID as a record-page URL',
      'https://openalex.org/works/W2741809807',
      'https://openalex.org/W2741809807',
    ],
    ['the same ID behind leading zeros', 'W02741809807', 'https://openalex.org/W2741809807'],
    ['a legacy venue ID answered as a source', 'V137773608', 'https://openalex.org/S137773608'],
    ['a concept ID', 'C41008148', 'https://openalex.org/C154945302'],
    ['a different letter', 'W4298487478', 'https://openalex.org/A5107863564'],
    ['a DOI', '10.1038/nature12373', SURVIVOR_URL],
    ['a DOI URL', 'https://doi.org/10.1038/nature12373', SURVIVOR_URL],
    ['a Funder Registry DOI', '10.13039/100000001', 'https://openalex.org/F4320306076'],
    ['an arXiv DOI', '10.48550/arXiv.1706.03762', SURVIVOR_URL],
    ['an arXiv ID', '1706.03762', SURVIVOR_URL],
    ['a prefixed arXiv ID', 'arXiv:1706.03762', SURVIVOR_URL],
    ['an old-style arXiv ID', 'hep-th/9901001', SURVIVOR_URL],
    ['a PMID', '12345678', SURVIVOR_URL],
    ['a prefixed PMID', 'PMID:12345678', SURVIVOR_URL],
    ['a PMCID', 'PMC1234567', SURVIVOR_URL],
    ['an ORCID', '0000-0002-1825-0097', 'https://openalex.org/A5023888391'],
    ['a ROR URL', 'https://ror.org/00hx57361', 'https://openalex.org/I20089843'],
    ['a bare ROR', '013meh722', 'https://openalex.org/I20089843'],
    ['an ISSN', '1234-5678', 'https://openalex.org/S137773608'],
    ['a keyword slug shaped like an ID', 'A1', 'https://openalex.org/keywords/a1'],
    ['a keyword URL', 'https://openalex.org/keywords/a1', 'https://openalex.org/keywords/a2'],
    ['an ID with characters past it', 'W4298487478#x', SURVIVOR_URL],
    ['an ID inside other text', 'see W4298487478', SURVIVOR_URL],
    ['an empty request', '', SURVIVOR_URL],
    ['a returned keyword record', 'W4298487478', 'https://openalex.org/keywords/w83951533'],
    ['a returned ID of another host', 'W4298487478', 'https://example.org/W83951533'],
  ])('finds no merge for %s', (_label, requested, returned) => {
    expect(idMerge(requested, returned)).toBeUndefined();
  });
});

describe('mergedIdNotice (gh #155)', () => {
  it('names the merged-away ID and the record shown in its place', () => {
    expect(mergedIdNotice({ from: 'W4298487478', into: 'W83951533' })).toBe(
      'W4298487478 was merged into W83951533; the record below is W83951533.',
    );
  });
});

describe('meta.merged_ids output (gh #155)', () => {
  const PAIRS = [
    { id: 'https://openalex.org/W4298487478', merge_into_id: SURVIVOR_URL },
    {
      id: 'https://openalex.org/W4302314821',
      merge_into_id: 'https://openalex.org/W1874710839',
    },
  ];

  it('advertises an optional array of strict {id, merge_into_id} pairs', () => {
    const schema = z.toJSONSchema(z.object({ merged_ids: mergedIdsOutputSchema }), {
      io: 'output',
    });
    expect(schema.required ?? []).not.toContain('merged_ids');
    expect(schema).toMatchObject({
      properties: {
        merged_ids: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'merge_into_id'],
            additionalProperties: false,
            properties: { id: { type: 'string' }, merge_into_id: { type: 'string' } },
          },
        },
      },
    });
  });

  it('renders every pair on one line whose URLs link as themselves', () => {
    const line = renderMergedIds(PAIRS);
    expect(line).toBe(
      '**Merged IDs:** https://openalex.org/W4298487478 merged into https://openalex.org/W83951533; https://openalex.org/W4302314821 merged into https://openalex.org/W1874710839',
    );
    expect(nonAutolinks(line)).toEqual([]);
    expect(renderedText(line)).toBe(
      'Merged IDs: https://openalex.org/W4298487478 merged into https://openalex.org/W83951533; https://openalex.org/W4302314821 merged into https://openalex.org/W1874710839',
    );
  });

  it('escapes upstream text that is not a plain URL, so the parse reads it back as sent', () => {
    const pair = { id: '*W1* [x](y)', merge_into_id: '<b>W2</b>\n# W3' };
    const line = renderMergedIds([pair]);
    expect(renderedText(line)).toBe(`Merged IDs: ${pair.id} merged into ${pair.merge_into_id}`);
    expect(parseMarkdown(line).children.map((node) => node.type)).toEqual(['paragraph']);
  });
});
