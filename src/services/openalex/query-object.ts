/**
 * @fileoverview OpenAlex's query object (OQO): the JSON form of a query that `POST /` runs, for what
 * the entity endpoints cannot do. A caller's filters reach it through OpenAlex's own translator, so
 * they mean what they mean in a filter string.
 * @module services/openalex/query-object
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

import type { OpenAlexClient } from './openalex-client.js';
import { type EntityType, isRecord } from './types.js';

/** One filter clause, or several joined. OpenAlex writes the operator only when it isn't `is`. */
export type QueryObjectFilter =
  | { column_id: string; operator?: string; value: unknown }
  | { filters: QueryObjectFilter[]; join: 'and' | 'or' };

/** One statistic to compute over each group; `count` alone takes no column. */
export interface QueryObjectMeasure {
  column_id?: string;
  measure: string;
}

/** One level of groups. `where` keeps the groups that meet it. */
export interface QueryObjectSplit {
  column_id: string;
  where?: Record<string, unknown>;
}

/** The parts of a query object this server reads or sets. The rest passes through as translated. */
export interface QueryObject extends Record<string, unknown> {
  calculate?: QueryObjectMeasure[];
  filter_rows?: QueryObjectFilter[];
  get_rows: string;
  group_by?: QueryObjectSplit[];
  sort_by?: { column_id: string; direction: 'asc' | 'desc' }[];
}

/**
 * OpenAlex stops a query object at 11 seconds with an HTTP 400 that says so. A shorter timeout
 * would report that refusal as a dead upstream, and send the query again.
 */
const QUERY_OBJECT_TIMEOUT_MS = 15_000;

/**
 * A refusal echoes the whole query ahead of its message, so the capture has to outrun a long filter
 * list for the message to survive.
 */
const QUERY_OBJECT_ERROR_BODY_BYTES = 32_768;

interface QueryObjectRequestOptions {
  /** What is left of the tool call's deadline, across every attempt. */
  deadlineMs: number;
}

/** `POST /query`: a query in one of OpenAlex's forms, answered as a query object without running it. */
async function readQuery(
  client: OpenAlexClient,
  body: { oxurl: string } | { oqo: QueryObject },
  ctx: Context,
  { deadlineMs }: QueryObjectRequestOptions,
): Promise<QueryObject> {
  const answer = await client.request('/query', {}, ctx, {
    body,
    deadlineMs,
    errorBodyLimit: QUERY_OBJECT_ERROR_BODY_BYTES,
    timeoutMs: QUERY_OBJECT_TIMEOUT_MS,
  });
  const oqo = isRecord(answer) ? answer.oqo : undefined;
  if (!isRecord(oqo) || typeof oqo.get_rows !== 'string') {
    throw serviceUnavailable('OpenAlex translated the query to nothing it can run.', {
      path: '/query',
      reason: 'upstream_unavailable',
    });
  }
  return oqo as QueryObject;
}

/**
 * Translate a list request's filter string and corpus into a query object. Free, with no limit on
 * its length. OpenAlex drops `include_pulled` and `include_parts` from a translation without saying
 * so; they go in the URL of the request that runs the query. A filter it cannot translate fails.
 */
export function translateToQueryObject(
  client: OpenAlexClient,
  request: { corpus?: string | undefined; entityType: EntityType; filter?: string | undefined },
  ctx: Context,
  options: QueryObjectRequestOptions,
): Promise<QueryObject> {
  const search = new URLSearchParams();
  if (request.filter) search.set('filter', request.filter);
  if (request.corpus) search.set('corpus', request.corpus);
  const query = search.size > 0 ? `?${search}` : '';
  return readQuery(client, { oxurl: `/${request.entityType}${query}` }, ctx, options);
}

/**
 * A query object as OpenAlex reads it: each column under OpenAlex's own name, so an alias such as
 * `is_oa` comes back `open_access.is_oa`. Free. An unknown column, or one of the wrong type for its
 * statistic, fails.
 */
export function checkQueryObject(
  client: OpenAlexClient,
  oqo: QueryObject,
  ctx: Context,
  options: QueryObjectRequestOptions,
): Promise<QueryObject> {
  return readQuery(client, { oqo }, ctx, options);
}

/**
 * Run a query object at a list's price. `params` go in the URL (`per_page`, `cursor`,
 * `include_pulled`, `include_parts`); OpenAlex ignores `filter` and `corpus` there. `view` holds
 * what it reads beside the query in the body, such as a list's `select`.
 */
export function runQueryObject(
  client: OpenAlexClient,
  query: { oqo: QueryObject; params: Record<string, string>; view?: Record<string, unknown> },
  ctx: Context,
  { deadlineMs }: QueryObjectRequestOptions,
): Promise<unknown> {
  return client.request('/', query.params, ctx, {
    body: { ...query.view, oqo: query.oqo },
    deadlineMs,
    errorBodyLimit: QUERY_OBJECT_ERROR_BODY_BYTES,
    timeoutMs: QUERY_OBJECT_TIMEOUT_MS,
  });
}
