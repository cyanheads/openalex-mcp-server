/**
 * @fileoverview Tests for reading OpenAlex's error bodies: the envelope of the entity endpoints,
 * the validation report of the query-object endpoints, and a body cut in the middle.
 * @module services/openalex/request-errors.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import {
  parseOpenAlexErrorBody,
  throwNormalizedRequestError,
} from '@/services/openalex/request-errors.js';

/** The 429 a spent keyed budget gets, as OpenAlex sends it. */
const DAILY_BUDGET_BODY = {
  error: 'Rate limit exceeded',
  message:
    'Insufficient budget. This request costs $0.001 but you only have $0 remaining. Resets at 21:31 UTC. Need more? Add funds at https://openalex.org/pricing',
  reason: 'daily_budget',
  retryAfter: 39436,
};

/** The 400 `POST /query` and `POST /` answer an unknown filter column with. */
const INVALID_COLUMN_BODY = {
  oqo: { get_rows: 'works', filter_rows: [{ column_id: 'zzbogus', value: '1' }] },
  validation: {
    valid: false,
    errors: [
      {
        type: 'invalid_column',
        message: "'zzbogus' is not a valid column.",
        location: 'filter_rows[0].column_id',
      },
    ],
    warnings: [],
  },
};

/** Cut `text` the way the framework captures an over-long body: both ends around a marker. */
function cutBody(text: string): string {
  return `${text.slice(0, 250)}…[${text.length - 500} bytes elided]…${text.slice(-250)}`;
}

/** Normalize a failed request and return the error it throws. */
function normalized(status: number, body: unknown, path = '/works'): McpError {
  const responseBody = typeof body === 'string' ? body : JSON.stringify(body);
  const upstream = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Fetch failed', {
    statusCode: status,
    responseBody,
  });
  try {
    throwNormalizedRequestError(upstream, { path, params: {}, keyed: true, timeoutMs: 10_000 });
  } catch (error) {
    return error as McpError;
  }
}

describe('parseOpenAlexErrorBody', () => {
  it('reads the reason beside the error and message', () => {
    expect(parseOpenAlexErrorBody(JSON.stringify(DAILY_BUDGET_BODY))).toMatchObject({
      error: 'Rate limit exceeded',
      reason: 'daily_budget',
      truncated: false,
    });
  });

  it('reads the reason of a body cut in the middle', () => {
    const body = JSON.stringify({ ...DAILY_BUDGET_BODY, message: `Spent. ${'x'.repeat(600)}` });
    expect(parseOpenAlexErrorBody(cutBody(body))).toMatchObject({
      reason: 'daily_budget',
      truncated: true,
    });
  });

  it('reads a code sent in place of a reason', () => {
    const body = {
      error: 'Collection not found',
      message: 'Collection col_AAAAAAAAAA not found.',
      code: 'collection_not_found',
    };
    expect(parseOpenAlexErrorBody(JSON.stringify(body))?.reason).toBe('collection_not_found');
  });

  it('reads every message of a validation report, and where the first applies', () => {
    const [first] = INVALID_COLUMN_BODY.validation.errors;
    const body = {
      ...INVALID_COLUMN_BODY,
      validation: {
        valid: false,
        errors: [
          first,
          {
            type: 'invalid_value',
            message: "'x' is not a year.",
            location: 'filter_rows[1].value',
          },
        ],
      },
    };
    expect(parseOpenAlexErrorBody(JSON.stringify(body))).toEqual({
      error: undefined,
      message: "'zzbogus' is not a valid column. 'x' is not a year.",
      reason: 'invalid_column',
      location: 'filter_rows[0].column_id',
      truncated: false,
    });
  });

  it('reads the validation message at the end of a body cut in the middle', () => {
    const long = {
      ...INVALID_COLUMN_BODY,
      oqo: { get_rows: 'works', filter_rows: [{ column_id: 'zzbogus', value: 'W1|'.repeat(900) }] },
    };
    expect(parseOpenAlexErrorBody(cutBody(JSON.stringify(long)))).toMatchObject({
      message: "'zzbogus' is not a valid column.",
      truncated: true,
    });
  });

  it.each([
    ['an empty report', { validation: { valid: true, errors: [], warnings: [] } }],
    ['a report of the wrong shape', { validation: { errors: 'nope' } }],
    ['errors that are not objects', { validation: { errors: [null, 'x', { message: 7 }] } }],
  ])('leaves the message unknown for %s', (_label, body) => {
    expect(parseOpenAlexErrorBody(JSON.stringify(body))?.message).toBeUndefined();
  });
});

describe('throwNormalizedRequestError on a 429', () => {
  it.each([
    ['daily_budget', 'You have used today’s allowance.'],
    ['insufficient_credits', 'This list costs more than you have left.'],
  ])('fails %s as a spent budget whatever its wording', (reason, message) => {
    const error = normalized(429, { error: 'Rate limit exceeded', message, reason });
    expect(error.data).toMatchObject({ reason: 'upstream_budget_exhausted', retryable: false });
  });

  it.each([
    ['requests_per_second', 'Too many requests. Your daily budget is not affected: 0.4 remaining.'],
    ['first_dollar', 'New accounts can spend $0.10 every 5 minutes. Insufficient budget for now.'],
    ['reference_check', 'Another list is being checked. Nothing was charged.'],
  ])('keeps %s a throttle whatever its wording', (reason, message) => {
    const error = normalized(429, { error: 'Rate limit exceeded', message, reason });
    expect(error.data?.reason).toBe('rate_limited');
    expect(error.data?.retryable).toBeUndefined();
  });

  /**
   * OpenAlex prices a grouped query object before it runs, and refuses one that costs more than is
   * left today with a code in `error` and no `reason` (https://help.openalex.org/api/errors/).
   */
  it('fails a grouped query that costs more than is left as a spent budget', () => {
    const error = normalized(429, {
      error: 'not_enough_credits',
      message: 'This table costs $0.0002, and you have $0.0001 left today.',
      cost: [{ step: 'table of groups', credits: 2 }],
      fix: 'Run it after your daily reset.',
    });
    expect(error.data).toMatchObject({ reason: 'upstream_budget_exhausted', retryable: false });
  });

  it('reads the wording of a refusal sent without a reason', () => {
    const error = normalized(429, {
      error: 'Rate limit exceeded',
      message: 'Insufficient budget.',
    });
    expect(error.data?.reason).toBe('upstream_budget_exhausted');
  });
});

/** The query object's translator words a name in an ID filter its own way (live, 2026-12-29). */
describe('throwNormalizedRequestError on a query object with a name in an ID filter', () => {
  const invalidValue = (message: string) => ({
    oqo: { get_rows: 'works' },
    validation: {
      valid: false,
      errors: [{ type: 'invalid_value', message, location: 'filter_rows[0].value' }],
    },
  });

  it.each([
    "Value 'Einstein' is not a valid authors ID for column 'authorships.author.id'. authors IDs start with 'A' (e.g. A12345).",
    "Value 'O'Brien' is not a valid authors ID for column 'authorships.author.id'. authors IDs start with 'A' (e.g. A12345).",
    "Value 'I97018004' is not a valid authors ID for column 'authorships.author.id'. 'I97018004' is an OpenAlex institutions ID; authors IDs start with 'A'.",
  ])('fails it as a value to resolve: %s', (message) => {
    expect(normalized(400, invalidValue(message), '/query').data?.reason).toBe(
      'upstream_invalid_id_value',
    );
  });

  it.each([
    "Value 'africa' is not a valid continents code for column 'authorships.institutions.continent'. Did you mean 'q15'?",
    "Value '2016-2018' does not match the type 'number' of column 'publication_year'",
  ])('leaves a value to respell alone: %s', (message) => {
    expect(normalized(400, invalidValue(message), '/query').data?.reason).toBe(
      'upstream_invalid_params_other',
    );
  });
});

describe('throwNormalizedRequestError on a 504', () => {
  /** The answer to a grouped search that runs past nine seconds, as OpenAlex sends it. */
  const QUERY_TIMEOUT_BODY = {
    error: 'Gateway timeout',
    message:
      'Your query took longer than 9 seconds and was stopped before completing. This usually means a very broad search (e.g. many OR/AND/NOT terms). Please narrow the query and try again. You were not charged for this request.',
    reason: 'query_timeout',
    timeout_seconds: 9,
  };

  it('does not send a query OpenAlex stopped as too slow again, and says to narrow it', () => {
    const error = normalized(504, QUERY_TIMEOUT_BODY);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.message).toBe(QUERY_TIMEOUT_BODY.message);
    expect(error.data).toMatchObject({ reason: 'upstream_timeout', retryable: false });
    expect(error.data?.recovery).toMatchObject({ hint: expect.stringContaining('fewer') });
  });

  it.each([
    ['a slow API', { error: 'Gateway timeout', message: 'The API is slow.', reason: 'api_slow' }],
    ['a gateway page', '<html><body>504 Gateway Time-out</body></html>'],
  ])('leaves %s to the retry ladder and the contract recovery', (_label, body) => {
    const error = normalized(504, body);
    expect(error.data?.reason).toBe('upstream_timeout');
    expect(error.data?.retryable).toBeUndefined();
    expect(error.data?.recovery).toBeUndefined();
  });
});

describe('throwNormalizedRequestError on a 404', () => {
  /** The answer to a filter naming a collection that is missing, deleted, or private. */
  const collection = (id: string) => ({
    error: 'Collection not found',
    message: `Collection ${id} not found.`,
    code: 'collection_not_found',
  });

  it.each(['/works', '/authors', '/autocomplete/institutions'])(
    'fails an unknown collection on %s as a filter value, not a missing entity (gh #189)',
    (path) => {
      const error = normalized(404, collection('col_AAAAAAAAAA'), path);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toBe('Collection col_AAAAAAAAAA not found.');
      expect(error.data).toMatchObject({
        reason: 'collection_not_found',
        path,
        upstreamError: 'Collection not found',
        upstreamMessage: 'Collection col_AAAAAAAAAA not found.',
      });
    },
  );

  it('reads it off a body cut in the middle', () => {
    const body = JSON.stringify(collection(`col_${'A'.repeat(900)}`));
    expect(normalized(404, cutBody(body)).data?.reason).toBe('collection_not_found');
  });

  it.each([
    ['another JSON 404', { error: 'Not Found', message: 'Institution 00f54p054 not found' }],
    ['a work titled like one', { error: 'Not Found', message: 'Collection not found' }],
    ['an HTML page', '<!doctype html><title>404 Not Found</title>'],
  ])('keeps %s a missing entity', (_label, body) => {
    const error = normalized(404, body, '/works/W1');
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data?.reason).toBe('entity_not_found');
  });
});

describe('throwNormalizedRequestError on a collection joined to another value', () => {
  /** The 400 a list answers `authorships.institutions.country_code:col_LV29j8URoX US` with. */
  const body = {
    error: 'Invalid query parameters error.',
    message:
      "'col_LV29j8URoX US' can't be read. A filter value can join collections and plain values with | (OR), with no spaces around them and no empty or null value, like authorships.institutions.country_code:col_abc123|col_def456. For anything else use OQL: https://help.openalex.org/api/oql/",
  };

  it('says how to AND the two in a call a tool takes, in place of a query language none does', () => {
    const error = normalized(400, body);

    expect(error.data?.reason).toBe('upstream_invalid_params_other');
    expect(error.message).toBe(
      "'col_LV29j8URoX US' can't be read. A filter value can join collections and plain values with | (OR), with no spaces around them and no empty or null value, like authorships.institutions.country_code:col_abc123|col_def456.",
    );
    expect(error.data?.recovery).toEqual({
      hint: 'Join a collection ID to other values with "|" alone, with no empty value and no null. To AND it with a value, keep the collection in this key and put the value in a second key that reaches the same records: on works, {"authorships.institutions.country_code": "col_LV29j8URoX", "institutions.country_code": "US"} matches works with authors in the EU27 and in the US.',
    });
    expect(error.data?.upstreamMessage).toBe(body.message);
  });

  it('leaves the recovery of any other refused value to the tool', () => {
    const error = normalized(400, {
      error: 'Invalid query parameters error.',
      message: "collection col_LV29j8URoX is type 'countries', not valid for /works",
    });

    expect(error.data?.recovery).toBeUndefined();
  });
});

describe('throwNormalizedRequestError on a validation report', () => {
  it('fails an unknown filter column as an invalid field, under its own message', () => {
    const error = normalized(400, INVALID_COLUMN_BODY, '/');
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toBe("'zzbogus' is not a valid column.");
    expect(error.data).toMatchObject({
      reason: 'upstream_invalid_params',
      upstreamMessage: "'zzbogus' is not a valid column.",
    });
  });

  /** Each refusal of a query object, live on 2026-12-29, and the reason whose recovery fits it. */
  it.each([
    [
      'upstream_invalid_measure',
      "'percent' takes a yes/no column; 'fwci' isn't one.",
      { type: 'invalid_measure', location: 'calculate[1].column_id' },
    ],
    [
      'upstream_unmeasured_group_by',
      "'collection' is not a groupable column on 'works'",
      { type: 'invalid_column', location: 'group_by[2].column_id' },
    ],
    [
      'upstream_unmeasured_group_by',
      "Splitting by best_open_version isn't available in calculations yet. Group by it without a calculation (today's group by), or split by another field.",
      { type: 'split_not_available', location: null },
    ],
    [
      'upstream_invalid_params_other',
      "Value '0-10' does not match the type 'number' of column 'cited_by_count'",
      { type: 'invalid_value_type', location: 'filter_rows[2].value' },
    ],
    [
      'upstream_invalid_params_other',
      'A query can split its works at most 3 times; this one splits 4 times.',
      { type: 'too_many_splits', location: 'group_by' },
    ],
  ])('fails one as %s, with its message: %s', (reason, message, detail) => {
    const error = normalized(400, {
      oqo: { get_rows: 'works' },
      validation: { valid: false, errors: [{ ...detail, message }], warnings: [] },
    });
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toBe(message);
    expect(error.data?.reason).toBe(reason);
  });

  it.each([
    [
      'upstream_unmeasured_group_by',
      'decimal_needs_bins',
      "apc_paid.value_usd is a decimal, so it can't split works by value.",
    ],
    [
      'upstream_unmeasured_group_by',
      'split_needs_bins',
      "awards_count can't split works by each value.",
    ],
    [
      'upstream_unmeasured_group_by',
      'split_not_available',
      "Splitting by locations.version isn't available in calculations yet.",
    ],
    [
      'query_too_slow',
      'query_too_slow',
      'This query ran past the 11-second limit while calculating the groups, so it was stopped.',
    ],
    [
      'upstream_invalid_params_other',
      'invalid_cursor',
      "That cursor isn't one this query gave out.",
    ],
  ])('fails one sent without a report as %s (%s)', (reason, code, message) => {
    const error = normalized(400, { error: code, message, fix: 'Do this.', oqo: {} }, '/');
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.message).toBe(message);
    expect(error.data).toMatchObject({ reason, upstreamError: code, upstreamMessage: message });
  });
});
