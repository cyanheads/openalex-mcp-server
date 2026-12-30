/**
 * @fileoverview Tests for the text a keyword or exact `query` sends to OpenAlex. (gh #187)
 * @module tests/mcp-server/tools/query-input.test
 */

import { describe, expect, it } from 'vitest';
import { readSearchText } from '@/mcp-server/tools/query-input.js';
import { nodeTypes, renderedText } from '../../helpers/markdown.js';

const READ_AS_NOT =
  'OpenAlex reads the `!` at the start of `query` as NOT, so this search matches the records that do not match the rest of `query`. To search for a name that starts with `!`, put the `!` inside the quotes, as in `"!Kung San"`. To exclude one term, write NOT before that term.';

describe('readSearchText', () => {
  it.each([
    ['a name', '!Kung San', 'Kung San'],
    ['a run of "!"', '!!Kung San', 'Kung San'],
    ['a space after it', '! Kung San', 'Kung San'],
    ['"!" and spaces mixed', '! !\tKung San', 'Kung San'],
    ['a non-breaking space after it', '!\u00a0Kung', 'Kung'],
    ['a name with a second click', '!O!Kung', 'O!Kung'],
    ['a name that opens with an apostrophe', "!'Auni", "'Auni"],
    ['one word', '!cancer', 'cancer'],
    ['a CSS keyword', '!important css', 'important css'],
    ['a band name before a group', '!!! (band)', '(band)'],
    ['a run before a phrase', '!!"Kung San"', '"Kung San"'],
    ['a NOT of the caller’s own', '!NOT x', 'NOT x'],
    ['other punctuation', '!?', '?'],
    ['trailing spaces, sent as typed', '!Kung ', 'Kung '],
  ])('drops a leading "!" from %s', (_label, query, sent) => {
    expect(readSearchText(query)).toEqual({
      query: sent,
      notice: `The \`!\` at the start of \`query\` was dropped: OpenAlex reads it as NOT and returns every record that does not match the rest. This searched \`query=${JSON.stringify(sent)}\`. To exclude a term, write NOT before it.`,
    });
  });

  it.each([
    '!"machine learning"',
    '!(kung OR san)',
    '! (kung OR san)',
    '! "Kung San"',
    '!“Kung San”',
    '!„Kung San“',
    '!"Kung San" AND women',
    '!"" kung',
    '!()',
  ])('sends %s as typed and says it runs as NOT', (query) => {
    expect(readSearchText(query)).toEqual({ query, notice: READ_AS_NOT });
  });

  it.each([
    '!',
    '!!!',
    '! ! ',
    '"',
    '""',
    '"" ""',
    '" "',
    '!""',
    '! "" ',
    '!!""',
    '“”',
    '!“”',
    '"“',
    ' ',
    '\u00a0\n',
  ])('finds no text to search for in %j', (query) => {
    expect(readSearchText(query)).toBeUndefined();
  });

  it.each([
    'Kung San',
    '...',
    '?',
    '*',
    '()',
    '(!Kung San)',
    '"!"',
    'the',
    ' !Kung San',
    ' !!!',
    'Kung !San',
    'Yahoo!',
    '"!Kung San"',
    'NOT x',
    'NOT ""',
    "''",
    '«»',
    '！Kung San',
    'ǃKung San',
  ])('sends %j as typed, with no notice', (query) => {
    expect(readSearchText(query)).toEqual({ query });
  });

  it('keeps caller markup and line breaks inside the notice’s code span', () => {
    const { notice = '' } = readSearchText('!Kung `x` *y*\n\n# San [a](https://evil.test)') ?? {};
    expect(notice).not.toContain('\n');
    expect(
      nodeTypes(notice).filter((type) => ['emphasis', 'heading', 'link'].includes(type)),
    ).toEqual([]);
    expect(renderedText(notice)).toContain(
      'This searched query="Kung `x` *y*\\n\\n# San [a](https://evil.test)".',
    );
  });
});
