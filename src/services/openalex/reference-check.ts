/**
 * @fileoverview OpenAlex's reference check, `POST /references/check`: the one billed request a list
 * goes out in, when it may be sent again, and its validated answer.
 * @module services/openalex/reference-check
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

import { countdown, type OpenAlexClient, spentBudget } from './openalex-client.js';
import { normalizeProviderText } from './provider-text.js';

const REFERENCE_CHECK_PATH = '/references/check';

/** Most references OpenAlex takes in one list. */
export const MAX_REFERENCES_PER_LIST = 100;
/**
 * The length OpenAlex takes for one reference, in UTF-16 units, as `String.length` counts. It
 * refuses the whole list over one reference outside it.
 */
export const MIN_REFERENCE_LENGTH = 3;
export const MAX_REFERENCE_LENGTH = 1000;

/** What OpenAlex tells clients to wait: a list usually takes seconds, and a minute when it is busy. */
const CHECK_TIMEOUT_MS = 90_000;

/**
 * How long after the first request a refused list may still be sent again: the two longest waits
 * the retry ladder honors. A deadline over the whole call would instead cut off a request OpenAlex
 * may already be charging for.
 */
const RETRY_WINDOW_MS = 60_000;

/** Node's and Bun's codes for a connection that never opened, so OpenAlex received nothing. */
const NEVER_CONNECTED_CODES: ReadonlySet<unknown> = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const providerText = z.string().transform(normalizeProviderText);

/** OpenAlex holds works with no DOI, title, year, or source. */
const WorkSchema = z.object({
  id: z.string(),
  doi: z.string().nullable(),
  title: providerText.nullable(),
  publication_year: z.number().nullable(),
  authors: z.array(providerText),
  source: providerText.nullable(),
  is_retracted: z.boolean(),
  is_pulled: z.boolean(),
});

/**
 * The answer. A list is paid for by the time it is read, so one odd result must not sink the rest:
 * statuses, types, and differences stay open strings, and a field left out reads as null or empty,
 * since OpenAlex does not document what a result with status `error` carries.
 */
const ReferenceCheckSchema = z.object({
  meta: z.object({
    count: z.number(),
    found: z.number(),
    uncertain: z.number(),
    not_found: z.number(),
    error: z.number(),
    identifier_mismatches: z.number(),
  }),
  results: z.array(
    z.object({
      raw_reference_string: z.string(),
      status: z.string(),
      matched_on: z.string().nullable().default(null),
      match_probability: z.number().nullable().default(null),
      work_id: z.string().nullable().default(null),
      work: WorkSchema.nullable().default(null),
      differences: z.array(z.string()).default([]),
      identifiers: z
        .array(
          z.object({
            type: z.string(),
            value: z.string(),
            status: z.string(),
            work_id: z.string().nullable().default(null),
            work: WorkSchema.nullable().default(null),
          }),
        )
        .default([]),
      note: z.string().nullish(),
    }),
  ),
});

export type ReferenceCheck = z.infer<typeof ReferenceCheckSchema>;

/** Did the connection fail to open? The code sits on the runtime's own error, down the causes. */
function neverConnected(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ('code' in cause && NEVER_CONNECTED_CODES.has(cause.code)) return true;
  }
  return false;
}

/** OpenAlex charges nothing for an error status, nor for a request it never received. */
function isUncharged(error: McpError): boolean {
  return typeof error.data?.statusCode === 'number' || neverConnected(error);
}

/** The uncharged failures that clear by waiting: a throttle, an overload, no connection. */
function isWorthResending(error: unknown): boolean {
  if (!(error instanceof McpError)) return false;
  const { reason, statusCode } = error.data ?? {};
  return (
    statusCode === 503 || (statusCode === 429 && reason === 'rate_limited') || neverConnected(error)
  );
}

/**
 * The failure of a list OpenAlex may have checked and charged for, saying what it charged when the
 * answer got far enough to show it. `cause` reaches the log, so it must not quote a reference.
 */
function outcomeUnknown(what: string, ctx: Context, cause?: Error): McpError {
  const costUsd = spentBudget(ctx)?.costUsd;
  const charge =
    costUsd === undefined
      ? 'It may have checked and charged for this list.'
      : `It charged $${costUsd} for this list.`;
  return serviceUnavailable(
    `${what} ${charge}`,
    {
      path: REFERENCE_CHECK_PATH,
      reason: 'check_outcome_unknown',
      ...(costUsd !== undefined && { costUsd }),
    },
    cause && { cause },
  );
}

/** `outcomeUnknown()` for a request that ended with neither an error status nor a readable answer. */
function lostAnswer(error: McpError, ctx: Context): McpError {
  if (error.code === JsonRpcErrorCode.Timeout) {
    return outcomeUnknown(
      `OpenAlex did not finish answering within ${CHECK_TIMEOUT_MS / 1000} seconds.`,
      ctx,
      error,
    );
  }
  if (error.data?.errorSource !== undefined) {
    return outcomeUnknown(
      'The connection to OpenAlex failed before its whole answer arrived.',
      ctx,
      error,
    );
  }
  // Its message says what was wrong with the body. It is not the cause, whose data and own cause
  // quote the body, which opens with the references.
  return outcomeUnknown(`${error.message.replace(/\.$/, '')}.`, ctx);
}

/**
 * Check a list of up to `MAX_REFERENCES_PER_LIST` references, each within the length bounds, in one
 * request at $0.001 a reference. `results` keeps the list's order.
 *
 * A list goes out again only after a failure OpenAlex charges nothing for. Any other failure after
 * the request left (a timeout, a dropped connection, an unreadable answer) fails at once as
 * `check_outcome_unknown`, since sending the list again could charge for it twice.
 */
export async function checkReferences(
  client: OpenAlexClient,
  references: readonly string[],
  ctx: Context,
): Promise<ReferenceCheck> {
  const retryTimeLeft = countdown(RETRY_WINDOW_MS);
  let answer: unknown;
  try {
    answer = await client.request(REFERENCE_CHECK_PATH, {}, ctx, {
      body: { references },
      timeoutMs: CHECK_TIMEOUT_MS,
      isTransient: (error) => isWorthResending(error) && retryTimeLeft() > 0,
    });
  } catch (error) {
    if (ctx.signal.aborted || !(error instanceof McpError) || isUncharged(error)) throw error;
    throw lostAnswer(error, ctx);
  }

  const parsed = ReferenceCheckSchema.safeParse(answer);
  if (!parsed.success) {
    throw outcomeUnknown(
      'OpenAlex answered with results this server cannot read.',
      ctx,
      parsed.error,
    );
  }
  if (parsed.data.results.length !== references.length) {
    throw outcomeUnknown(
      `The number of results OpenAlex returned (${parsed.data.results.length}) is not the number of references sent (${references.length}), so none can be matched to its reference.`,
      ctx,
    );
  }
  return parsed.data;
}
