/**
 * @fileoverview URL sanitization for error messages. Strips operator-injected query params
 * (the `api_key` account credential and the `mailto` polite-pool identifier, plus any future
 * internal additions) so they never reach MCP clients via thrown error text. `api_key` is a
 * real secret under OpenAlex usage-based pricing — the allowlist below is what keeps it out
 * of surfaced errors.
 * @module services/openalex/url-redaction
 */

/**
 * Query params the caller actually controls. Anything else on the URL (the `api_key`
 * account credential, the `mailto` polite-pool email, future auth tokens or identifiers) is
 * dropped before the URL is surfaced in an error message. Allowlist over denylist — the
 * `api_key` credential won't silently leak because nobody remembered to add it to a blocklist.
 * NEVER add `api_key` or `mailto` here.
 */
const CALLER_PARAMS = new Set([
  'q',
  'search',
  'search.exact',
  'search.semantic',
  'filter',
  'sort',
  'select',
  'per_page',
  'page',
  'cursor',
  'sample',
  'seed',
  'group_by',
  'corpus',
  'include_pulled',
  'include_parts',
]);

/** Sentence punctuation a greedy URL match can carry past the URL's own end. */
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ')', ']', '!']);

/**
 * Drop every query param except the caller-controlled allowlist. Everything before the query is
 * kept as written: re-serializing it through `URL` would percent-encode the `…` the framework's
 * fetch helper puts in place of a path (`/%E2%80%A6`), and any non-ASCII ID in it. The query is
 * filtered whether or not the whole string parses as a URL, in one pass over its params, so the
 * work stays linear in the query's length.
 */
export function redactUrl(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart < 0) return url;
  const params = [...new URLSearchParams(url.slice(queryStart + 1))];
  const kept = params.filter(([key]) => CALLER_PARAMS.has(key));
  if (kept.length === params.length) return url;
  const query = new URLSearchParams(kept).toString();
  return `${url.slice(0, queryStart)}${query ? `?${query}` : ''}`;
}

/**
 * Scan a string for embedded URLs and redact each one. Used at the error-formatting site
 * because the framework's fetch helper formats messages as `Fetch failed for <URL>. Status: …`
 * — the URL chunk has to be sanitized in place.
 */
export function redactUrlsInMessage(message: string): string {
  return message.replace(/https?:\/\/\S+/g, (match) => {
    // Greedy match may slurp sentence punctuation (the trailing `.` in "URL. Status: …").
    // Peel it off, sanitize the body, restore the trailing chars outside the URL. The scheme's
    // `:` and `/` stop the scan, so the body is never empty.
    let end = match.length;
    while (TRAILING_PUNCTUATION.has(match.charAt(end - 1))) end--;
    return redactUrl(match.slice(0, end)) + match.slice(end);
  });
}
