/**
 * @fileoverview Failed OpenAlex requests: reading the error body, and throwing each failure under
 * the reason the tools' error contracts declare.
 * @module services/openalex/request-errors
 */

import {
  conflict,
  forbidden,
  invalidParams,
  invalidRequest,
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  serviceUnavailable,
  timeout,
  unauthorized,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { httpStatusToErrorCode } from '@cyanheads/mcp-ts-core/utils';

import { getFieldCatalog } from './field-catalog.js';
import { rankFields } from './field-ranker.js';
import { parseGroupBy } from './group-by.js';
import { isGroupableField } from './groupable-fields.js';
import { type EntityType, isEntityType, isRecord } from './types.js';
import { redactUrlsInMessage } from './url-redaction.js';

type ErrorFactory = (
  message: string,
  data?: Record<string, unknown>,
  options?: ErrorOptions,
) => McpError;

/**
 * `JsonRpcErrorCode` → `{ factory, reason }` for shaping normalized OpenAlex throws.
 * Driven by `httpStatusToErrorCode` so the status-table stays in lockstep with the
 * framework. `reason` is the literal carried on `data.reason`; the framework matches it
 * against the calling tool's contract and fills that entry's recovery hint.
 */
export const NORMALIZED_THROW_BY_CODE: Partial<
  Record<JsonRpcErrorCode, { factory: ErrorFactory; reason: string }>
> = {
  [JsonRpcErrorCode.InvalidParams]: { factory: invalidParams, reason: 'upstream_invalid_params' },
  [JsonRpcErrorCode.InvalidRequest]: {
    factory: invalidRequest,
    reason: 'upstream_invalid_request',
  },
  [JsonRpcErrorCode.Unauthorized]: { factory: unauthorized, reason: 'upstream_unauthorized' },
  [JsonRpcErrorCode.Forbidden]: { factory: forbidden, reason: 'upstream_forbidden' },
  [JsonRpcErrorCode.NotFound]: { factory: notFound, reason: 'entity_not_found' },
  [JsonRpcErrorCode.Timeout]: { factory: timeout, reason: 'upstream_timeout' },
  [JsonRpcErrorCode.Conflict]: { factory: conflict, reason: 'upstream_conflict' },
  [JsonRpcErrorCode.ValidationError]: {
    factory: validationError,
    reason: 'upstream_validation_failed',
  },
  [JsonRpcErrorCode.RateLimited]: { factory: rateLimited, reason: 'rate_limited' },
  [JsonRpcErrorCode.ServiceUnavailable]: {
    factory: serviceUnavailable,
    reason: 'upstream_unavailable',
  },
};

/**
 * Permissive extractors for OpenAlex's `error` and `message` fields when the body
 * is truncated mid-string (framework caps `responseBody` at 500 bytes; OpenAlex
 * valid-fields listings exceed ~1 KB). The terminator `"|…|$` accepts a closing
 * quote, the framework's truncation ellipsis, or end of string — so whatever
 * survived the cap still gets extracted.
 */
const TRUNCATED_ERROR_FIELD_RE = /"error"\s*:\s*"((?:[^"\\]|\\.)*?)(?:"|…|$)/;
const TRUNCATED_MESSAGE_FIELD_RE = /"message"\s*:\s*"((?:[^"\\]|\\.)*?)(?:"|…|$)/;
const TRUNCATED_REASON_FIELD_RE = /"(?:reason|code)"\s*:\s*"(\w+)"/;
const ELIDED_BODY_MARKER_RE = /…\[\d+ bytes? elided\]…/;

/** What a failed response's body says, whichever of OpenAlex's envelopes it came in. */
interface UpstreamErrorBody {
  error?: string | undefined;
  /** Where in a query object the first validation error applies, such as `filter_rows[0].column_id`. */
  location?: string | undefined;
  message?: string | undefined;
  /** OpenAlex's own code for the refusal: `reason`, `code`, or the first validation error's `type`. */
  reason?: string | undefined;
  /** The body was cut in the middle, so a message can be missing its end. */
  truncated: boolean;
}

function stringAt(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * The errors of a query-object refusal, `{"validation": {"errors": [{type, message, location}]}}`,
 * which `/query` and `/` send in place of `error` and `message`.
 */
function validationReport(
  body: Record<string, unknown>,
): Pick<UpstreamErrorBody, 'location' | 'message' | 'reason'> | undefined {
  const errors = isRecord(body.validation) ? body.validation.errors : undefined;
  if (!Array.isArray(errors)) return;
  const reported = errors
    .filter(isRecord)
    .filter((error) => stringAt(error, 'message') !== undefined);
  const [first] = reported;
  if (first === undefined) return;
  return {
    location: stringAt(first, 'location'),
    message: reported.map((error) => stringAt(error, 'message')).join(' '),
    reason: stringAt(first, 'type'),
  };
}

/**
 * Read a failed response's body. JSON.parse works for un-truncated bodies; falls back to regex so
 * the useful prefix of the upstream message still reaches the caller when the body was cut
 * mid-string. `truncated` distinguishes the two paths so downstream sanitization can act only on
 * bodies that were actually cut.
 */
export function parseOpenAlexErrorBody(responseBody: unknown): UpstreamErrorBody | null {
  if (typeof responseBody !== 'string') return null;

  try {
    const parsed = JSON.parse(responseBody);
    if (!isRecord(parsed)) return null;

    return {
      error: stringAt(parsed, 'error'),
      message: stringAt(parsed, 'message'),
      reason: stringAt(parsed, 'reason') ?? stringAt(parsed, 'code'),
      ...validationReport(parsed),
      truncated: ELIDED_BODY_MARKER_RE.test(responseBody),
    };
  } catch {
    const error = TRUNCATED_ERROR_FIELD_RE.exec(responseBody)?.[1];
    const message = TRUNCATED_MESSAGE_FIELD_RE.exec(responseBody)?.[1];
    const reason = TRUNCATED_REASON_FIELD_RE.exec(responseBody)?.[1];
    if (error === undefined && message === undefined && reason === undefined) return null;
    return { error, message, reason, truncated: true };
  }
}

/**
 * OpenAlex 400 messages append an alphabetically-sorted enumeration of valid field
 * names ("Valid fields are: a, b, c, ..."). When the response body was truncated
 * mid-list the surviving prefix misleads agents into believing the early-alphabet
 * fields are the complete set. Strip the list when truncation occurred — the raw
 * upstream prefix stays available on `data.upstreamMessage` for debugging.
 */
const VALID_FIELDS_BOUNDARY_RE = /\s*Valid fields\b.*/is;
export function stripTruncatedValidFieldsList(message: string): string {
  if (!VALID_FIELDS_BOUNDARY_RE.test(message)) return message;
  return `${message.replace(VALID_FIELDS_BOUNDARY_RE, '').trim()} (list of valid fields omitted — was truncated upstream; see OpenAlex docs)`;
}

/**
 * Regex to extract the rejected field name from an OpenAlex 400 message.
 * Matches patterns like:
 *   "funder is not a valid field for group_by"
 *   "totally_made_up_field is not a valid select field"
 *   "nonexistent_filter is not a valid field"
 * Capture group 1 = the rejected field name.
 */
export const REJECTED_FIELD_RE = /^([a-z0-9_.]+)\s+is not a valid/i;

/**
 * OpenAlex 400 emitted when a relevance-score sort is requested without an active search
 * (no `query` and no `*.search` filter): "Must include a search query (such as ?search=…)
 * in order to sort by relevance_score." Names no rejected field, so `describe_fields` is the
 * wrong next move — the caller needs a search, not a corrected field name.
 */
const SORT_REQUIRES_SEARCH_RE = /must include a search query/i;

/**
 * OpenAlex 400 emitted when group_by targets a field it cannot aggregate — a raw date, a
 * float, or a `*.search` operator ("Cannot group by date, number, or search fields."), a
 * field it refuses by name ("Cannot group by display_name."), or one it has not built
 * ("Group by referenced_works is not supported at this time."). Either way the field name is
 * valid; the caller needs a groupable field, not a corrected name.
 */
const UNGROUPABLE_GROUP_BY_RE = /cannot group by|\bgroup by \S+ is not supported\b/i;

/**
 * OpenAlex 400 emitted when an entity-ID filter receives something that isn't an ID —
 * typically a name: "'Albert' is not a valid OpenAlex ID." (upstream splits the value on
 * whitespace before validating, so only the first token is named). The fix is to resolve
 * the name to an ID first, which no other 400 shape's recovery says. Capture group 1 is the
 * quoted value, when present — `isGroupByIdRejection` reads it.
 */
const INVALID_ID_VALUE_RE = /(?:'([^']*)'\s+)?is not a valid OpenAlex ID/i;

/**
 * The query object's wording of the same mistake: "Value 'Einstein' is not a valid authors ID for
 * column 'authorships.author.id'. authors IDs start with 'A' (e.g. A12345)." A value of a short
 * list, such as a continent, is "not a valid continents code" there, and has no ID to resolve.
 */
const INVALID_ID_COLUMN_VALUE_RE = /^Value '.*?' is not a valid \w+ ID for column '/s;

/**
 * The same invalid-ID 400 also answers a group_by upstream cannot aggregate: authors grouped
 * by `concepts.id`, `concept.id`, or `x_concepts.id` gets "'41008148' is not a valid OpenAlex
 * ID.", naming a concept ID from upstream's own aggregation. Upstream validates `filter` before
 * `group_by`, so a quoted value the request's filter carries is the caller's bad ID; anything
 * else on a group_by request — including a request with no filter at all — is the group_by.
 */
function isGroupByIdRejection(
  quotedValue: string | undefined,
  requestParams: Record<string, string>,
): boolean {
  if (!requestParams.group_by) return false;
  const filter = requestParams.filter;
  return !filter || (quotedValue !== undefined && !filter.includes(quotedValue));
}

/**
 * OpenAlex 400 emitted when the search text exceeds the length it accepts: the body's `error`
 * reads "Search query too long" and its `message` quotes both the submitted length and the
 * ceiling — "Your search is too long (1890 characters; the limit is 1500)." The cap covers
 * `search` and `search.semantic`, on every entity type; `search.exact` and the `.search` filters
 * have none. The bound is upstream's to move, so it is reported from the message rather than
 * pinned as a local `.max()` that would drift.
 */
const QUERY_TOO_LONG_RE = /\bsearch\b(?: query)?(?: is)? too long\b/i;

/**
 * OpenAlex 400 emitted when works search meets a `*` or `?` in stemmed text — `search=` (the
 * keyword `query`) or a `.search` filter that has a `.search.exact` form — in two wordings:
 * "Wildcards (* or ?) require exact (no-stem) search. …" and "Wildcards (* or ?) require the
 * exact (no-stem) field. "title.search" is stemmed, …". The message names the `.search.exact`
 * key to use instead. Only a query of up to three words, or one with AND, OR, or NOT, gets it: in a
 * longer one OpenAlex reads both characters as punctuation and answers with the results.
 */
const WILDCARD_REQUIRES_EXACT_RE = /^Wildcards \(\* or \?\) require\b/;

/**
 * OpenAlex 400 emitted for a `*` with too few characters before it, in `query` (keyword or
 * exact) or any `.search` filter, on every entity type: "A * wildcard needs at least 3 leading
 * characters: "A*". …". No search mode lifts it. On works, such a `*` in a query of several words
 * without quotes or operators (`A* search`) is punctuation and is not refused.
 */
const WILDCARD_PREFIX_TOO_SHORT_RE = /^A \* wildcard needs at least \d+ leading characters\b/;

/**
 * A single upstream HTTP 400 spans several distinct failure shapes, each needing a different
 * caller recovery. Pick the declared tool reason from the message shape so the per-tool
 * `recovery` hint (filled by the framework from the reason) matches the actual failure instead of
 * always claiming a rejected field name. Ordering: the two wildcard checks run first — they are
 * anchored at the message start, and the requires-exact message ends by quoting the caller's
 * query, so a quote holding another shape's wording ("cannot group by micro*") must never reach
 * the unanchored probes below. The over-long-query and ID-value checks come next, the shapes
 * naming a concrete upstream concept; the field-name check is anchored at string start; the rest
 * are keyword probes; anything unmatched falls through to a neutral `_other` reason so no shape
 * inherits the field-name recovery by default. The invalid-ID shape alone also reads the
 * request's own `filter`/`group_by` params, because upstream sends it for two different mistakes.
 */
function classifyInvalidParamsReason(
  rawMessage: string | undefined,
  requestParams: Record<string, string>,
): string {
  if (rawMessage !== undefined) {
    if (WILDCARD_REQUIRES_EXACT_RE.test(rawMessage)) return 'upstream_wildcard_requires_exact';
    if (WILDCARD_PREFIX_TOO_SHORT_RE.test(rawMessage)) return 'upstream_wildcard_prefix_too_short';
    if (QUERY_TOO_LONG_RE.test(rawMessage)) return 'query_too_long';
    if (INVALID_ID_COLUMN_VALUE_RE.test(rawMessage)) return 'upstream_invalid_id_value';
    const invalidId = INVALID_ID_VALUE_RE.exec(rawMessage);
    if (invalidId) {
      return isGroupByIdRejection(invalidId[1], requestParams)
        ? 'upstream_ungroupable_group_by'
        : 'upstream_invalid_id_value';
    }
    if (REJECTED_FIELD_RE.test(rawMessage)) return 'upstream_invalid_params';
    if (SORT_REQUIRES_SEARCH_RE.test(rawMessage)) return 'upstream_sort_requires_search';
    if (UNGROUPABLE_GROUP_BY_RE.test(rawMessage)) return 'upstream_ungroupable_group_by';
  }
  return 'upstream_invalid_params_other';
}

/**
 * Longest `q`, in Unicode code points, that `/autocomplete/{entity_type}` answers. Past it, a
 * query holding an ASCII letter gets an HTML 500 on every attempt, on all eight typed endpoints;
 * cross-entity `/autocomplete` has no such bound. The bound is upstream's to move, so it only
 * relabels a 500 that already happened rather than rejecting input: if OpenAlex raises it, the
 * branch never fires; if it lowers it, the shorter failures stay `upstream_unavailable`.
 */
const AUTOCOMPLETE_QUERY_MAX_CODE_POINTS = 1000;

/**
 * The code-point length of a typed autocomplete `q` past `AUTOCOMPLETE_QUERY_MAX_CODE_POINTS` —
 * the one request shape whose HTTP 500 is a caller error rather than an outage — or undefined.
 * Counted in code points, as upstream counts: `length` would count an emoji twice.
 */
function overLongAutocompleteQuery(
  path: string,
  params: Record<string, string>,
): number | undefined {
  if (!path.startsWith('/autocomplete/') || params.q === undefined) return;
  const codePoints = [...params.q].length;
  return codePoints > AUTOCOMPLETE_QUERY_MAX_CODE_POINTS ? codePoints : undefined;
}

/**
 * The start of the HTTP 400 `message` OpenAlex sends when a semantic search's query-embedding
 * call fails for any reason but a timeout — `APIQueryParamsError(f"Failed to embed query: {e}")`
 * in ourresearch/openalex-elastic-api `core/semantic_search.py` (`embed_query`). The rest is the
 * embedding client's exception text: an HTTP error from the embedding service (its own 429 among
 * them, which is not this caller's rate), a connection failure, or a parse error — every one an
 * upstream fault, and one that names the embedding service's host.
 */
const SEMANTIC_EMBED_FAILURE_PREFIX = 'Failed to embed query:';

/**
 * The HTTP 400 `message` OpenAlex sends when its embedding service is not configured (same module,
 * `get_embedding_client`) — an upstream fault worded as a parameter error.
 */
const SEMANTIC_NOT_CONFIGURED_MESSAGE = 'Semantic search is not configured';

/**
 * Recovery for every `upstream_unavailable` failure of a semantic search — a relabelled embedding
 * failure, the 503 OpenAlex sends when the embedding timed out, or any other outage — since a
 * keyword search does not depend on the embedding service and can answer while it is down.
 */
export const SEMANTIC_UNAVAILABLE_HINT =
  'OpenAlex semantic search is failing upstream. Retry in a minute, or rerun with search_mode "keyword", which does not depend on it.';

/** Is this request a semantic search? `search.semantic` is the parameter only that mode sends. */
function isSemanticSearch(params: Record<string, string>): boolean {
  return params['search.semantic'] !== undefined;
}

/**
 * Did OpenAlex fail a semantic search's query embedding? Matched on the request mode and on the
 * whole `message` shape — anchored at its start — so no caller-error 400 (an unsupported semantic
 * filter, a missing query, two search methods at once) and no keyword-mode 400 ever matches.
 */
function isSemanticEmbedFailure(
  statusCode: number | undefined,
  rawMessage: string | undefined,
  params: Record<string, string>,
): boolean {
  return (
    statusCode === 400 &&
    isSemanticSearch(params) &&
    rawMessage !== undefined &&
    (rawMessage.startsWith(SEMANTIC_EMBED_FAILURE_PREFIX) ||
      rawMessage === SEMANTIC_NOT_CONFIGURED_MESSAGE)
  );
}

/**
 * OpenAlex's `reason` on the HTTP 504 for a query it stopped at 9 seconds. The same query runs the
 * same 9 seconds again (three times of three, live, 2026-12-29), so the retry ladder would keep the
 * caller waiting half a minute for the same answer. `api_slow`, its other 504, clears by waiting.
 */
const QUERY_TIMEOUT_REASON = 'query_timeout';

/** What to do about one, in place of the contract's advice to retry after a short delay. */
const QUERY_TIMEOUT_HINT =
  'The same request will likely be stopped again, so make it lighter before sending it: fewer wildcards and OR terms, on works a search of titles and abstracts instead of full text (title_and_abstract.search), or narrower filters.';

/** Reason for a 429 caused by daily-budget exhaustion rather than burst throttling. */
export const BUDGET_EXHAUSTED_REASON = 'upstream_budget_exhausted';

/**
 * Recovery for a spent daily budget on a server that sends no API key. It runs on the smaller
 * anonymous budget, so a key is the one fix besides waiting. A keyed server's budget is already
 * the larger one, and a caller of a shared endpoint cannot set the server's environment, so that
 * case keeps the key-neutral recovery each tool's contract declares.
 */
export const BUDGET_EXHAUSTED_KEYLESS_HINT =
  "This server's daily OpenAlex budget is spent, so retrying now will not succeed. It refills once a day at a fixed time, and the error's retryAfter is the seconds until then. The server sends no OpenAlex API key, so it runs on the smaller anonymous budget; setting OPENALEX_API_KEY to a free key (https://openalex.org/settings/api) raises it.";

/**
 * The `error` field of the body OpenAlex refuses a request with when it filters or sorts by a
 * field its paid plans gate: `created_date`, `updated_date`, and, as filters, their `from_`/`to_`
 * forms, on any entity type, list, group_by, or autocomplete. The status is HTTP 403, and was 429
 * until November 2026, so the body alone identifies it. Its `message` names the first refused
 * clause, a filter before a sort (live, 2026-12-14): `The "from_created_date:2026-10-01" filter is
 * part of daily sync, which comes with the Member+ and Partner plans. See
 * https://help.openalex.org/access/sync/ for details.`, or `Sorting by "updated_date:desc" is part
 * of daily sync, …`. No wait clears it.
 */
const PLAN_UPGRADE_REQUIRED_ERROR = 'Plan upgrade required';

/**
 * OpenAlex's code for a `col_…` ID that names no collection this server can read: missing, deleted,
 * or private to another account. Its HTTP 404 answers a list, a group_by, or an autocomplete whose
 * filter names one, so the ID is a filter value to fix and no entity is missing.
 */
const COLLECTION_NOT_FOUND_REASON = 'collection_not_found';

/**
 * The HTTP 400 `message` OpenAlex refuses a filter value with when it joins a collection to anything
 * by other than a `|`: an AND, an empty alternative, or `null`. It ends by advising OQL, which no
 * tool offers, so that sentence is dropped from the message.
 */
const COLLECTION_JOIN_RE = /can't be read\. A filter value can join collections\b/;
const OQL_ADVICE_RE = / For anything else use OQL:.*$/s;

/** What to do about one: OpenAlex reads the AND from two keys. */
const COLLECTION_JOIN_HINT =
  'Join a collection ID to other values with "|" alone, with no empty value and no null. To AND it with a value, keep the collection in this key and put the value in a second key that reaches the same records: on works, {"authorships.institutions.country_code": "col_LV29j8URoX", "institutions.country_code": "US"} matches works with authors in the EU27 and in the US.';

/**
 * The opening of a plan-gated refusal's `message`, capturing which input it names and the field:
 * `The "<field>:<value>" filter …`, or `Sorting by "<field>" …` with an optional `:asc`/`:desc`
 * after the field. OpenAlex reads `-` in a field name as `_` and echoes it as sent.
 */
const PLAN_GATED_CLAUSE_RE = /^(The|Sorting by) "([\w.-]+)[:"]/;

/**
 * The server's own message for a plan-gated filter or sort, naming the one the upstream message
 * opens with. The name is read as a field-name run only, so caller text the upstream clause echoes
 * cannot carry markdown or a line break into the message.
 */
export function planGatedMessage(upstreamMessage: string | undefined): string {
  const [, opening, field] = PLAN_GATED_CLAUSE_RE.exec(upstreamMessage ?? '') ?? [];
  let subject = 'A filter or sort in this request';
  if (field !== undefined) {
    subject = opening === 'The' ? `The \`${field}\` filter` : `Sorting by \`${field}\``;
  }
  return `${subject} needs a paid OpenAlex plan, which this server's OpenAlex access does not include.`;
}

/**
 * The `error` field of the HTTP 400 OpenAlex refuses a request with when its path and query run
 * past 8,190 bytes, whichever parameter carries the length. Past about 64 KB the edge in front of
 * it answers HTTP 414 with an empty body instead.
 */
const REQUEST_TOO_LONG_ERROR = 'Request URL too long';

/** The two sizes that refusal's `message` opens with: the request's, and the most OpenAlex reads. */
const REQUEST_SIZES_RE = /^Your request URL is (\d+) bytes, over the (\d+)-byte limit/;

/**
 * The server's own message for a request longer than OpenAlex reads. The upstream one goes on to
 * advise a POST with the query as OQL, which no tool offers.
 */
function requestTooLongMessage(upstreamMessage: string | undefined): string {
  const [, sent, limit] = REQUEST_SIZES_RE.exec(upstreamMessage ?? '') ?? [];
  if (sent === undefined) return 'This request is longer than OpenAlex reads.';
  const [sentBytes, limitBytes] = [sent, limit].map((n) => Number(n).toLocaleString('en-US'));
  return `This request is ${sentBytes} bytes long, over the ${limitBytes} OpenAlex reads.`;
}

/**
 * OpenAlex returns 429 for unrelated conditions: a throttle that clears in seconds, and a balance
 * too small for the request, which waiting out the throttle does not cure. The recoveries are
 * opposites, so they need separate reasons. (A plan-gated refusal is classified before this, on its
 * body's `error`, whatever its status.)
 *
 * The body's `reason` decides when there is one, since OpenAlex says the wording can change. These
 * are the ones that mean the balance is too small; every other one is a throttle. A grouped query
 * object that costs more than is left today sends its code, `not_enough_credits`, in `error`.
 */
const BUDGET_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'daily_budget',
  'insufficient_credits',
  'not_enough_credits',
]);

/** A refusal sent without a `reason` (a shared `mailto`, a group of free keys), by its wording. */
const BUDGET_EXHAUSTED_RE = /insufficient budget|budget[^.]*remaining/i;

/** Tell a balance too small for the request from a throttle, the default. */
function classifyRateLimitReason(upstream: UpstreamErrorBody | null): string {
  const isBudgetRefusal =
    BUDGET_REFUSAL_CODES.has(upstream?.reason ?? upstream?.error ?? '') ||
    (upstream?.reason === undefined &&
      BUDGET_EXHAUSTED_RE.test(upstream?.message ?? upstream?.error ?? ''));
  return isBudgetRefusal ? BUDGET_EXHAUSTED_REASON : 'rate_limited';
}

/**
 * OpenAlex's codes for a group_by field it counts in a plain aggregation and splits by in no query
 * object: a version field, a decimal, or a count such as an author's `awards_count`. Its own advice,
 * to group into bins, is one no tool offers.
 */
const UNMEASURED_GROUP_BY_CODES: ReadonlySet<string> = new Set([
  'decimal_needs_bins',
  'split_needs_bins',
  'split_not_available',
]);

/**
 * The reason for a query object OpenAlex refused, from its own code for the refusal: `error`, or the
 * first validation error's `type` with where in the query it applies. Undefined for a refusal whose
 * message alone decides, as on every other request.
 */
function queryObjectReason(upstream: UpstreamErrorBody): string | undefined {
  const code = upstream.reason ?? upstream.error;
  if (code === undefined) return;
  if (code === 'invalid_column') {
    if (upstream.location?.startsWith('filter_rows')) return 'upstream_invalid_params';
    if (upstream.location?.startsWith('group_by')) return 'upstream_unmeasured_group_by';
  }
  if (UNMEASURED_GROUP_BY_CODES.has(code)) return 'upstream_unmeasured_group_by';
  if (code === 'invalid_measure') return 'upstream_invalid_measure';
  // Stopped at 11 seconds under HTTP 400, so it is no timeout to retry.
  return code === 'query_too_slow' ? 'query_too_slow' : undefined;
}

/**
 * Pick the reason for a normalized throw. Two upstream statuses carry several distinct
 * failure shapes under one error code — 400 (a wildcard in stemmed works search / a wildcard
 * with too short a prefix / over-long search text / non-ID filter value / rejected field /
 * relevance sort without a search / ungroupable group_by / the query object's own refusals) and
 * 429 (burst throttle vs. spent daily budget) — and each shape needs its own caller recovery, so
 * both discriminate on the upstream body, and the 400 invalid-ID shape on the request params too.
 * Every other code maps to a single reason.
 */
function resolveThrowReason(
  code: JsonRpcErrorCode,
  mappedReason: string,
  upstream: UpstreamErrorBody | null,
  requestParams: Record<string, string>,
): string {
  if (code === JsonRpcErrorCode.InvalidParams) {
    return (
      (upstream && queryObjectReason(upstream)) ??
      classifyInvalidParamsReason(upstream?.message ?? upstream?.error, requestParams)
    );
  }
  if (code === JsonRpcErrorCode.RateLimited) return classifyRateLimitReason(upstream);
  return mappedReason;
}

/**
 * Domain-language replacement for the framework's fetch-plumbing message on the failures
 * that never carry an HTTP status. `fetch GET <url> timed out.` describes this client, not
 * the upstream; the caller needs to read that OpenAlex did not answer.
 */
function domainMessageForFetchFailure(
  error: McpError,
  path: string,
  timeoutMs: number,
): string | undefined {
  switch (error.data?.errorSource) {
    case 'FetchTimeout':
      return `OpenAlex did not respond within ${timeoutMs / 1000}s for ${path}`;
    case 'FetchNetworkError':
    case 'FetchNetworkErrorWrapper':
      return `Could not reach the OpenAlex API for ${path}`;
    default:
      return;
  }
}

/** Recovery for a request OpenAlex redirects in a loop or to a location that is not http(s). */
const REDIRECT_FAILURE_HINT =
  'The same request fails the same way until OpenAlex fixes its redirect. Reach the entity another way: look it up by another of its identifiers (DOI, ORCID, ROR, PMID), or find it with a search.';

/**
 * The message for a redirect `fetchWithTimeout` refused to follow, or undefined for any other
 * failure: a chain past its hop limit (`too_many_redirects`), or a `Location` that is not an
 * http(s) URL (`invalid_url` — never the request URL itself, since the config accepts only an
 * http(s) base URL).
 */
function redirectFailureMessage(error: McpError, path: string): string | undefined {
  switch (error.data?.reason) {
    case 'too_many_redirects':
      return `OpenAlex redirected ${path} in a loop, so the request never reached a response.`;
    case 'invalid_url':
      return `OpenAlex redirected ${path} to a location that is not an http(s) URL, so the request never reached a response.`;
    default:
      return;
  }
}

/**
 * Which field list a rejected field belongs to. A select rejection says so ("… is not a valid
 * select field"). A rejected group_by key reads exactly like a rejected filter key ("… is not a
 * valid field."), so the fields of the request's own `group_by` — each of up to three, its
 * `:include_unknown` suffix dropped — tell the two apart: a group_by key is ranked against the
 * groupable filter fields only, so no suggestion names a field a group_by retry would fail on
 * (`publication_dat` → `publication_date`, a raw date).
 */
export function inferContext(
  message: string,
  rejectedField: string,
  requestParams: Record<string, string>,
): 'filter' | 'group_by' | 'select' {
  if (/\bselect\b/i.test(message)) return 'select';
  const groupBy = requestParams.group_by;
  return groupBy !== undefined &&
    parseGroupBy(groupBy, false).some(({ field }) => field === rejectedField)
    ? 'group_by'
    : 'filter';
}

/** A work's reference list, which only a resolved work ID opens, so a DOI never reads as one. */
const REFERENCE_LIST_PATH = /^\/works\/W\d+\/references$/;

/**
 * What a request path addresses: the entity type it reads, and its `route` — the path with a
 * by-ID segment written as `{id}`, so a log record names the endpoint without the caller's DOI,
 * ID, or slug. `/<entity_type>` (a list, filter, group_by, or sample request) and
 * `/<entity_type>/<id>` (an ID that may hold `/`, as a DOI does) read the first segment,
 * `/autocomplete/<entity_type>` reads the one after it, and any other path (cross-entity
 * `/autocomplete`, `/references/check`) names no entity type and is its own route. The timing suite
 * runs it on a caller-sized by-ID path.
 */
export function parseRequestPath(path: string): {
  entityType: EntityType | undefined;
  route: string;
} {
  const [first = '', second] = path.slice(1).split('/', 2);
  if (first === 'autocomplete') {
    return {
      entityType: second !== undefined && isEntityType(second) ? second : undefined,
      route: path,
    };
  }
  if (!isEntityType(first)) return { entityType: undefined, route: path };
  if (REFERENCE_LIST_PATH.test(path)) {
    return { entityType: first, route: '/works/{id}/references' };
  }
  return { entityType: first, route: second === undefined ? path : `/${first}/{id}` };
}

/**
 * Append ranked field suggestions and a describe_fields pointer to an
 * `upstream_invalid_params` error message when a rejected field name is
 * extractable from the upstream body.
 */
function appendFieldSuggestions(
  message: string,
  path: string,
  requestParams: Record<string, string>,
): string {
  const match = REJECTED_FIELD_RE.exec(message);
  if (!match?.[1]) return message;

  const rejectedField = match[1];
  const { entityType } = parseRequestPath(path);
  if (!entityType) return message;

  const context = inferContext(message, rejectedField, requestParams);
  const catalog = getFieldCatalog()[entityType];
  const pool =
    context === 'group_by'
      ? catalog.filter.filter((field) => isGroupableField(entityType, field))
      : catalog[context];
  const suggestions = rankFields(rejectedField, pool, 3);
  if (suggestions.length === 0) return message;

  const base = VALID_FIELDS_BOUNDARY_RE.test(message)
    ? message.replace(VALID_FIELDS_BOUNDARY_RE, '').trim()
    : message;

  return `${base} Did you mean: ${suggestions.join(', ')}? Browse all with openalex_describe_fields(entity_type, context).`;
}

/** The request a failure belongs to. */
interface FailedRequest {
  /** The server sends an API key, so a spent budget is that account's. */
  keyed: boolean;
  params: Record<string, string>;
  path: string;
  /** The per-attempt timeout the request ran under. */
  timeoutMs: number;
}

/**
 * Throw a failed request under the reason and message the calling tool's contract declares. The
 * credentials `fetchWithTimeout` puts in its message (the request URL) never survive it.
 */
export function throwNormalizedRequestError(
  error: unknown,
  { path, params, keyed, timeoutMs }: FailedRequest,
): never {
  if (!(error instanceof McpError)) {
    throw error;
  }

  const statusCode = typeof error.data?.statusCode === 'number' ? error.data.statusCode : undefined;
  // `fetchWithTimeout` marks the captured body (`body`, `responseBody`) server-only: it reads
  // here and lands in the failure log, and the marker rides every `{ ...error.data }` below, so
  // no client envelope carries it. `upstreamError` and `upstreamMessage` are what the caller
  // sees of the body.
  const upstream = parseOpenAlexErrorBody(error.data?.responseBody);
  const rawMessage = upstream?.message ?? upstream?.error;
  const upstreamFields = {
    ...(upstream?.error ? { upstreamError: upstream.error } : {}),
    ...(upstream?.message ? { upstreamMessage: upstream.message } : {}),
  };

  // A typed autocomplete `q` past the bound 500s on every attempt, with an HTML body that
  // names nothing — read as ServiceUnavailable it would be retried and reported as an outage.
  // `retryable: false` keeps it out of `withRetry`, and the recovery says to shorten the name.
  const overLongQuery = statusCode === 500 ? overLongAutocompleteQuery(path, params) : undefined;
  if (overLongQuery !== undefined) {
    throw invalidParams(
      `OpenAlex autocomplete failed on a ${overLongQuery.toLocaleString('en-US')}-character query — ${path} accepts at most ${AUTOCOMPLETE_QUERY_MAX_CODE_POINTS.toLocaleString('en-US')} characters.`,
      { ...error.data, path, reason: 'query_too_long', retryable: false },
      { cause: error },
    );
  }
  // A semantic search whose query embedding failed upstream comes back as a 400, but the request
  // was valid and the fault is transient. Thrown as the outage it is, it is retried like one, and
  // its message is the server's own: the upstream one names the embedding service's host, and
  // reaches the caller only as `data.upstreamMessage`.
  if (isSemanticEmbedFailure(statusCode, rawMessage, params)) {
    throw serviceUnavailable(
      'OpenAlex could not embed the query for semantic search. The failure is upstream; the request itself is valid.',
      {
        ...error.data,
        path,
        reason: 'upstream_unavailable',
        recovery: { hint: SEMANTIC_UNAVAILABLE_HINT },
        ...upstreamFields,
      },
      { cause: error },
    );
  }
  // A filter or sort OpenAlex serves only on a paid plan is refused with a status that misreads:
  // as a plain 403 it would be reported as an API key without access, and as a 429 retried as a
  // throttle, when the fix is to drop the filter or sort. The body decides, whatever the status.
  // `Forbidden` sits outside `withRetry`'s transient set, so the first request is the only one,
  // and `retryable: false` tells the caller the same. The message is the server's own; the
  // upstream text rides `upstreamError` and `upstreamMessage`.
  if (upstream?.error === PLAN_UPGRADE_REQUIRED_ERROR) {
    throw forbidden(
      planGatedMessage(upstream.message),
      {
        ...error.data,
        path,
        reason: 'upstream_plan_required',
        retryable: false,
        ...upstreamFields,
      },
      { cause: error },
    );
  }
  // By its status alone, an unknown collection in a filter would read as the entity a by-ID lookup
  // named being missing, and send the caller to check an ID that is fine. It fails as the filter
  // value it is, under a code no reader of a missing entity matches.
  if (upstream?.reason === COLLECTION_NOT_FOUND_REASON) {
    throw invalidParams(
      rawMessage ?? 'OpenAlex found no collection by an ID in the filters.',
      { ...error.data, path, reason: COLLECTION_NOT_FOUND_REASON, ...upstreamFields },
      { cause: error },
    );
  }
  if (rawMessage !== undefined && COLLECTION_JOIN_RE.test(rawMessage)) {
    throw invalidParams(
      rawMessage.replace(OQL_ADVICE_RE, ''),
      {
        ...error.data,
        path,
        reason: 'upstream_invalid_params_other',
        recovery: { hint: COLLECTION_JOIN_HINT },
        ...upstreamFields,
      },
      { cause: error },
    );
  }
  // The fix is to split what was sent, whichever part of it was long, so it gets a reason of its own
  // under each status.
  if (statusCode === 413 || statusCode === 414 || upstream?.error === REQUEST_TOO_LONG_ERROR) {
    throw invalidParams(
      requestTooLongMessage(upstream?.message),
      { ...error.data, path, reason: 'request_too_long', ...upstreamFields },
      { cause: error },
    );
  }
  // A redirect `fetchWithTimeout` refused arrives as a statusless `ValidationError` whose hint
  // ("Request the final URL directly …") names a fix no caller can make. The fault is in
  // OpenAlex's answer, so it fails as the outage reason every tool declares, with a recovery the
  // caller can follow. `retryable: false` keeps it out of `withRetry`, as its `ValidationError`
  // did — a loop repeats on every attempt, each up to 128 requests — and overrides the
  // contract's `retryable: true` on the wire, so the caller reads the same verdict.
  const redirectMessage = redirectFailureMessage(error, path);
  if (redirectMessage !== undefined) {
    throw serviceUnavailable(
      redirectMessage,
      {
        ...error.data,
        path,
        reason: 'upstream_unavailable',
        retryable: false,
        recovery: { hint: REDIRECT_FAILURE_HINT },
      },
      { cause: error },
    );
  }
  // Status-mapped failures classify off the HTTP status. Everything else — the client-side
  // `REQUEST_TIMEOUT_MS` abort, DNS/connection failures, and the `parseResponse` throws
  // (empty body, HTML, invalid JSON) — never carries a status, so the error's own code is
  // the signal. Routing both through the same table means the transient paths, which are
  // the slowest to fail, arrive with the reason and recovery hint their contract declares
  // instead of an unclassified re-throw.
  const code = statusCode === undefined ? error.code : httpStatusToErrorCode(statusCode);
  const normalized = code === undefined ? undefined : NORMALIZED_THROW_BY_CODE[code];

  if (code === undefined || normalized === undefined) {
    // No mapped reason for this code (a caller-side abort — an upstream 500 now maps to
    // ServiceUnavailable above). Framework fetch errors format the message as `Fetch failed
    // for <URL>. Status: …` — the URL carries the `api_key` credential and the `mailto`
    // identifier. Redact before bubbling.
    throw new McpError(error.code, redactUrlsInMessage(error.message), error.data, {
      cause: error,
    });
  }

  const { factory } = normalized;
  const reason = resolveThrowReason(code, normalized.reason, upstream, params);
  const queryStopped = statusCode === 504 && upstream?.reason === QUERY_TIMEOUT_REASON;
  // A truncated body's appended valid-fields list is misleading. For an invalid-field
  // 400, replace it with catalog-backed ranked suggestions; otherwise strip it. The two
  // are mutually exclusive — appendFieldSuggestions already drops the partial list, so it
  // must run on the raw message, not the stripped one.
  let sanitizedMessage = rawMessage;
  if (rawMessage !== undefined && upstream?.truncated) {
    const withSuggestions =
      code === JsonRpcErrorCode.InvalidParams
        ? appendFieldSuggestions(rawMessage, path, params)
        : rawMessage;
    sanitizedMessage =
      withSuggestions === rawMessage ? stripTruncatedValidFieldsList(rawMessage) : withSuggestions;
  }
  const message =
    sanitizedMessage ??
    domainMessageForFetchFailure(error, path, timeoutMs) ??
    (code === JsonRpcErrorCode.NotFound
      ? `Entity not found at ${path}`
      : redactUrlsInMessage(error.message));

  const data = {
    ...error.data,
    path,
    reason,
    // `RateLimited` sits in the framework's transient set, so `withRetry` would spend the
    // full attempt budget against a budget wall that stays up until the daily reset. This
    // flag is the framework's per-error opt-out from that loop; the contract's own
    // `retryable` field only informs the client and cannot stop our own retries.
    // A query OpenAlex stopped as too slow opts out for the same cause: a retry cannot succeed.
    ...(reason === BUDGET_EXHAUSTED_REASON || queryStopped ? { retryable: false } : {}),
    ...(queryStopped ? { recovery: { hint: QUERY_TIMEOUT_HINT } } : {}),
    // Only a keyless server can raise its budget with a key; an explicit hint wins over the
    // key-neutral one the framework fills from the contract.
    ...(reason === BUDGET_EXHAUSTED_REASON && !keyed
      ? { recovery: { hint: BUDGET_EXHAUSTED_KEYLESS_HINT } }
      : {}),
    // A keyword search can answer while semantic search is down, which the contract's generic
    // outage recovery cannot say; an explicit hint wins over it.
    ...(reason === 'upstream_unavailable' && isSemanticSearch(params)
      ? { recovery: { hint: SEMANTIC_UNAVAILABLE_HINT } }
      : {}),
    ...upstreamFields,
  };

  throw factory(message, data, { cause: error });
}
