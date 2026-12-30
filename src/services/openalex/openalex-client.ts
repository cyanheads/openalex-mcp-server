/**
 * @fileoverview The one HTTP path to OpenAlex: request URLs, credentials, timeouts, retries, budget
 * accounting, and normalized failures.
 * @module services/openalex/openalex-client
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  invalidParams,
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, logger, withExtra, withRetry } from '@cyanheads/mcp-ts-core/utils';

import { getServerConfig } from '@/config/server-config.js';

import { mergeUpstreamBudget, parseUpstreamBudget, type UpstreamBudget } from './budget.js';
import {
  inferContext,
  parseOpenAlexErrorBody,
  parseRequestPath,
  REJECTED_FIELD_RE,
  stripTruncatedValidFieldsList,
  throwNormalizedRequestError,
} from './request-errors.js';
import { isRecord } from './types.js';
import { redactUrlsInMessage } from './url-redaction.js';

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 1000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Timeout ceiling for the single unbilled probe checking whether a dotted select head was retired. */
const SELECT_HEAD_PROBE_TIMEOUT_MS = 5_000;

/** The `retry_deadline_exceeded` reason `withRetry` gives a request its `deadlineMs` ran out on. */
const RETRY_DEADLINE_EXCEEDED = 'retry_deadline_exceeded';

/**
 * Running budget total for one tool call, keyed by the request `Context` every request in
 * that call shares. A tool call can bill several upstream requests, and `ctx.enrich` is
 * last-wins per key, so the accumulator is what makes the reported cost the sum rather than
 * the final response's line item. Entries are collected with the context.
 */
const budgetByContext = new WeakMap<Context, UpstreamBudget>();

/**
 * Fold one response's accounting into the tool call's total and re-publish it as enrichment.
 * `ctx.enrich` is callable from the service layer and reaches `structuredContent` exactly as
 * if the handler had written it, so every upstream-calling tool gets the field by declaring
 * it — no per-handler plumbing, and multi-request tools report the true total.
 */
function recordBudget(budget: UpstreamBudget, ctx: Context): void {
  const total = mergeUpstreamBudget(budgetByContext.get(ctx), budget);
  budgetByContext.set(ctx, total);
  ctx.enrich({ budget: total });
}

/**
 * What this tool call has been billed so far, for a failure to report: enrichment reaches only a
 * successful result. Undefined when no answer has carried the accounting headers.
 */
export function spentBudget(ctx: Context): UpstreamBudget | undefined {
  return budgetByContext.get(ctx);
}

/**
 * Write one `OpenAlex response metrics` record at `info` for a billed (2xx) response, so an
 * operator can see which tool calls spent the daily budget. The budget figures come from the
 * headers every response shape carries; `db_response_time_ms` has no header and lives in `meta`,
 * absent on singleton lookups (no `meta` wrapper) and on a body that failed to parse.
 *
 * It goes through the module `logger`, the process log only: `ctx.log` would also send it to the
 * client on every upstream request, repeating the result's `budget`. `withExtra(ctx, …)` keeps
 * the call's `requestId` and `toolName` on the record. The request is named by `route` and its
 * parameter names, never their values: the path and the values carry the caller's identifiers,
 * query text, and filter values.
 */
function logResponseMetrics(
  parsed: unknown,
  budget: UpstreamBudget | undefined,
  path: string,
  params: Record<string, string>,
  ctx: Context,
): void {
  const meta = isRecord(parsed) ? parsed.meta : undefined;
  const db =
    isRecord(meta) && typeof meta.db_response_time_ms === 'number'
      ? meta.db_response_time_ms
      : undefined;
  if (budget === undefined && db === undefined) return;

  logger.info(
    'OpenAlex response metrics',
    withExtra(ctx, {
      route: parseRequestPath(path).route,
      params: Object.keys(params),
      ...(budget !== undefined && {
        costUsd: budget.costUsd,
        budgetRemainingUsd: budget.remainingUsd,
        budgetResetsInSeconds: budget.resetsInSeconds,
      }),
      ...(db !== undefined && { dbResponseTimeMs: db }),
    }),
  );
}

/** Parse a 2xx body, failing an empty, HTML, or truncated one as the outage it is. */
function parseResponse<T>(text: string, path: string): T {
  const trimmed = text.trim();
  const responsePreview = trimmed.slice(0, 200);

  if (!trimmed) {
    throw serviceUnavailable(`OpenAlex API returned an empty response for ${path}`, {
      path,
      reason: 'upstream_unavailable',
    });
  }

  if (/^<(!DOCTYPE\s+html|html[\s>])/i.test(trimmed)) {
    throw serviceUnavailable(`OpenAlex API returned HTML instead of JSON for ${path}`, {
      path,
      responsePreview,
      reason: 'upstream_unavailable',
    });
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch (error) {
    // Treated as ServiceUnavailable (not SerializationError) so withRetry's
    // transient set picks it up — OpenAlex truncates responses under load and
    // the next attempt usually succeeds.
    throw serviceUnavailable(
      `OpenAlex API returned invalid JSON for ${path}`,
      {
        path,
        responsePreview,
        reason: 'upstream_unavailable',
      },
      { cause: error },
    );
  }
}

/**
 * Start a deadline of `totalMs` now. The returned function reads what is left of it, for the
 * `deadlineMs` of the next request: zero or less once it has passed.
 */
export function countdown(totalMs: number): () => number {
  const startedAt = Date.now();
  return () => totalMs - (Date.now() - startedAt);
}

export interface RequestOptions {
  /** A JSON body. Present, the request is a POST. */
  body?: unknown;
  /**
   * What is left of a deadline spanning several requests: every attempt and backoff settles within
   * it. With none left the request fails as `upstream_timeout` before it is sent.
   */
  deadlineMs?: number | undefined;
  /** Bytes of a refusal's body to read, for one whose message follows a long echo of the request. */
  errorBodyLimit?: number;
  /** Which failures to send again, in place of `withRetry`'s own test. */
  isTransient?: (error: unknown) => boolean;
  /** Ends this request alone, beside the call's own `ctx.signal`. */
  signal?: AbortSignal;
  /** Per-attempt timeout, `REQUEST_TIMEOUT_MS` when unset. */
  timeoutMs?: number;
}

export class OpenAlexClient {
  private readonly baseUrl: string;
  /** The account API key, or an empty string on a server configured without one. */
  private readonly apiKey: string;
  private readonly mailto: string;

  constructor() {
    const config = getServerConfig();
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.mailto = config.mailto;
  }

  /** The full request URL, credentials included. */
  private buildRequestUrl(path: string, params: Record<string, string>): URL {
    const url = new URL(`${this.baseUrl}${path}`);
    // OpenAlex usage-based pricing (Feb 2026): the account credential authenticates as
    // `api_key=`. `mailto=` is now only a courtesy identifier (no budget/rate effect), sent
    // independently when OPENALEX_MAILTO is set. Both are stripped from any URL that surfaces
    // in an error by the url-redaction allowlist (neither is a caller-controlled param).
    if (this.apiKey) url.searchParams.set('api_key', this.apiKey);
    if (this.mailto) url.searchParams.set('mailto', this.mailto);
    for (const [key, value] of Object.entries(params)) {
      if (value) url.searchParams.set(key, value);
    }
    return url;
  }

  /** The length of the URL a request would go out under, credentials included. */
  requestUrlLength(path: string, params: Record<string, string>): number {
    return this.buildRequestUrl(path, params).href.length;
  }

  /**
   * Execute an HTTP request against the OpenAlex API with retry on transient failures. With
   * `deadlineMs`, every attempt and backoff settles within that many milliseconds, after which
   * the request fails as `upstream_timeout`, the reason every tool's contract declares, in place
   * of the retry ladder's own `retry_deadline_exceeded`.
   */
  async request(
    path: string,
    params: Record<string, string>,
    ctx: Context,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const {
      deadlineMs,
      body,
      errorBodyLimit,
      timeoutMs = REQUEST_TIMEOUT_MS,
      isTransient,
    } = options;
    if (deadlineMs !== undefined && deadlineMs <= 0) {
      throw timeout(`No time was left to ask OpenAlex for ${path} before this call's deadline.`, {
        path,
        reason: 'upstream_timeout',
      });
    }
    const timeLeft = deadlineMs === undefined ? undefined : countdown(deadlineMs);
    const operation = `OpenAlex ${path}`;
    const url = this.buildRequestUrl(path, params);

    ctx.log.debug('OpenAlex request', { path, params: Object.keys(params) });

    try {
      return await withRetry(
        async ({ signal }) => {
          try {
            const response = await fetchWithTimeout(url, timeoutMs, ctx, {
              ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
              ...(errorBodyLimit !== undefined && { errorBodyLimit }),
              headers: {
                Accept: 'application/json',
                ...(body !== undefined && { 'Content-Type': 'application/json' }),
              },
              signal,
            });
            // Only 2xx responses reach here — `fetchWithTimeout` throws on anything else, so a
            // throttled or budget-exhausted call surfaces through the error contract instead.
            const budget = parseUpstreamBudget(response.headers);
            // Recorded and logged whether or not the body parses: OpenAlex bills a 200 whether
            // or not its payload survives (it truncates under load), and `parseResponse` throws
            // on a truncated body. Counting only parsed bodies would drop the cost of every
            // attempt that gets retried, so the call's total and its log records would
            // under-report its real spend.
            if (budget) recordBudget(budget, ctx);
            let parsed: unknown;
            try {
              parsed = parseResponse(await response.text(), path);
              return parsed;
            } finally {
              logResponseMetrics(parsed, budget, path, params, ctx);
            }
          } catch (error) {
            throwNormalizedRequestError(error, {
              path,
              params,
              keyed: this.apiKey !== '',
              timeoutMs,
            });
          }
        },
        {
          operation,
          context: ctx,
          baseDelayMs: BASE_BACKOFF_MS,
          maxRetries: MAX_ATTEMPTS - 1,
          signal: options.signal ? AbortSignal.any([ctx.signal, options.signal]) : ctx.signal,
          ...(deadlineMs !== undefined && { deadlineMs }),
          ...(isTransient && { isTransient }),
        },
      );
    } catch (error: unknown) {
      if (error instanceof McpError && error.data?.reason === RETRY_DEADLINE_EXCEEDED) {
        throw timeout(
          `OpenAlex did not answer ${path} before this call's deadline.`,
          { ...error.data, path, reason: 'upstream_timeout' },
          { cause: error },
        );
      }
      const retired = await this.probeRetiredDottedSelect(error, path, params, ctx, timeLeft?.());
      if (retired) throw retired;
      throw error;
    }
  }

  /**
   * When OpenAlex rejects a dotted `select` field (`<head>.<rest> is not a valid select field`),
   * probe `<head>` once upstream to see whether `<head>` is a retired field carrying replacement
   * guidance (e.g. `volume` → `parent_works`). Pairing `<head>` with `,_probe` keeps even a newly
   * added valid field on an unbilled HTTP 400. Any outcome other than a custom-message HTTP 400
   * returns undefined so the caller keeps the original `upstream_invalid_params` error untouched;
   * a caller cancellation (`ctx.signal.aborted`) rethrows immediately.
   *
   * The probe goes to the rejected request's own `path`. OpenAlex prices a request by its path and
   * checks the daily budget before it reads `select`, so on a spent budget it refuses a list probe
   * with a 429 while a by-ID lookup, which is free, still gets its `select` checked — before the
   * ID is looked up, so a merged or unknown ID answers too (gh #167).
   */
  private async probeRetiredDottedSelect(
    error: unknown,
    path: string,
    params: Record<string, string>,
    ctx: Context,
    remainingMs: number | undefined,
  ): Promise<McpError | undefined> {
    if (
      ctx.signal.aborted ||
      !(error instanceof McpError) ||
      error.code !== JsonRpcErrorCode.InvalidParams ||
      error.data?.reason !== 'upstream_invalid_params' ||
      error.data?.statusCode !== 400
    ) {
      return;
    }
    const rawMessage =
      typeof error.data.upstreamMessage === 'string'
        ? error.data.upstreamMessage
        : typeof error.data.upstreamError === 'string'
          ? error.data.upstreamError
          : undefined;
    if (rawMessage === undefined) return;
    const rejectedField = REJECTED_FIELD_RE.exec(rawMessage)?.[1];
    if (!rejectedField) return;
    const dot = rejectedField.indexOf('.');
    if (dot <= 0) return;
    if (inferContext(rawMessage, rejectedField, params) !== 'select') return;
    const { entityType } = parseRequestPath(path);
    if (!entityType) return;

    const probeTimeoutMs =
      remainingMs === undefined
        ? SELECT_HEAD_PROBE_TIMEOUT_MS
        : Math.min(SELECT_HEAD_PROBE_TIMEOUT_MS, remainingMs);
    if (probeTimeoutMs <= 0) return;

    const head = rejectedField.slice(0, dot);
    const probeUrl = this.buildRequestUrl(path, {
      select: `${head},_probe`,
      ...(path === `/${entityType}` && { per_page: '1' }),
    });
    ctx.log.debug('Probing rejected dotted select head', { entityType, head });

    try {
      const response = await fetchWithTimeout(probeUrl, probeTimeoutMs, ctx, {
        headers: { Accept: 'application/json' },
        signal: ctx.signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return;
    } catch (probeError: unknown) {
      if (ctx.signal.aborted) {
        if (probeError instanceof McpError) {
          throw new McpError(
            probeError.code,
            redactUrlsInMessage(probeError.message),
            probeError.data,
            { cause: probeError },
          );
        }
        throw probeError;
      }
      if (!(probeError instanceof McpError) || probeError.data?.statusCode !== 400) return;
      const upstream = parseOpenAlexErrorBody(probeError.data.responseBody);
      // Only a non-empty `message` carries OpenAlex's retirement guidance; falling back to
      // `upstream.error` ("Invalid query parameters error.") would overwrite the original
      // `upstream_invalid_params` error and its field suggestions with a generic envelope title.
      const probeMessage = upstream?.message;
      if (!upstream || !probeMessage?.trim() || REJECTED_FIELD_RE.test(probeMessage)) return;
      const message = upstream.truncated
        ? stripTruncatedValidFieldsList(probeMessage)
        : probeMessage;
      return invalidParams(
        message,
        {
          ...probeError.data,
          path,
          reason: 'upstream_invalid_params_other',
          ...(upstream.error ? { upstreamError: upstream.error } : {}),
          upstreamMessage: probeMessage,
        },
        { cause: probeError },
      );
    }
  }
}
