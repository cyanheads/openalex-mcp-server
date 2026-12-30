/**
 * @fileoverview The text `openalex_search_entities` sends for a keyword or exact `query`. OpenAlex
 * reads a `!` that opens a search as NOT over the whole search, so a name that starts with one
 * (the !Kung San) would return every record that does not match it. A semantic search and
 * `/autocomplete` read the same `!` as text, so neither goes through here.
 * @module mcp-server/tools/query-input
 */

import { codeSpan } from '@/mcp-server/tools/escape-markdown.js';

/** Quote marks and spaces alone: a pair of quotes with no text in it matches the whole catalog. */
const NO_TEXT = /^[\s"“”„‟]*$/;

/** The `!` that opens a query, with any more of them and the spaces around them. */
const LEADING_BANGS = /^[!\s]+/;

/**
 * One `!` before a quoted phrase or a group, where it cannot be part of a name. OpenAlex takes the
 * space between them, and reads the curly quote marks as `"`. A run of them is no operator anyone
 * writes, and is a name of its own (`!!! (band)`), so it stays text.
 */
const NEGATED_PHRASE_OR_GROUP = /^!\s*["“”„‟(]/;

const READ_AS_NOT =
  'OpenAlex reads the `!` at the start of `query` as NOT, so this search matches the records that do not match the rest of `query`. To search for a name that starts with `!`, put the `!` inside the quotes, as in `"!Kung San"`. To exclude one term, write NOT before that term.';

/** A query as it is sent, and the notice for a leading `!`; no notice when it holds none. */
export interface SearchText {
  notice?: string;
  query: string;
}

/**
 * What a keyword or exact search sends for the caller's `query`, or undefined when it holds no
 * text to search for. A leading `!` is dropped as part of a name, except before a quoted phrase or
 * a group, which goes out as typed; every other query goes out as typed.
 */
export function readSearchText(query: string): SearchText | undefined {
  const text = query.startsWith('!') ? query.replace(LEADING_BANGS, '') : query;
  if (NO_TEXT.test(text)) return;
  if (text === query) return { query };
  if (NEGATED_PHRASE_OR_GROUP.test(query)) return { query, notice: READ_AS_NOT };
  return {
    query: text,
    notice: `The \`!\` at the start of \`query\` was dropped: OpenAlex reads it as NOT and returns every record that does not match the rest. This searched ${codeSpan(`query=${JSON.stringify(text)}`)}. To exclude a term, write NOT before it.`,
  };
}
