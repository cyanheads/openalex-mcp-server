/**
 * @fileoverview Build-time catalog generator for OpenAlex valid field names.
 *
 * Fetches one bogus `filter` and one bogus `select` request per entity type, parses the full
 * valid-field list from each 400 response body, prints every name missing from or extra in the
 * committed `src/services/openalex/field-catalog.json`, and writes the fetched lists there. With
 * `--check` it fetches and compares the same way, exits 1 on any difference, and writes nothing.
 *
 * Any answer other than an HTTP 400 carrying a parseable valid-field list fails the run in both
 * modes before anything is written, so a throttled or failed request never empties a list.
 *
 * Uses a direct `fetch` — NOT the framework's `fetchWithTimeout` — so the response body is never
 * truncated (the framework caps captured bodies at 500 bytes; OpenAlex's works filter list alone
 * is ~4800 bytes).
 *
 * `--check-filters` filters by every key OpenAlex lists, one request each, and exits 1 when one it
 * refuses is catalogued or one in `UNUSABLE_FILTER_FIELDS` works again. It writes nothing either.
 *
 * Run when the OpenAlex field list changes, and the two checks before a release:
 *   bun run generate:field-catalog
 *   bun run generate:field-catalog -- --check
 *   bun run generate:field-catalog -- --check-filters
 *
 * @module scripts/generate-field-catalog
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import committedCatalog from '../src/services/openalex/field-catalog.json' with { type: 'json' };

const BASE_URL = 'https://api.openalex.org';
const REQUEST_TIMEOUT_MS = 30_000;
/** Between two filter-key requests, so a pass over every key stays clear of the burst throttle. */
const KEY_CHECK_PAUSE_MS = 100;
const KEY_CHECK_ATTEMPTS = 3;
/** Before a filter-key request OpenAlex throttled or failed is sent again. */
const KEY_CHECK_RETRY_MS = 5_000;
const CATALOG_PATH = fileURLToPath(
  new URL('../src/services/openalex/field-catalog.json', import.meta.url),
);

const ENTITY_TYPES = [
  'works',
  'authors',
  'sources',
  'institutions',
  'topics',
  'keywords',
  'publishers',
  'funders',
  'awards',
] as const;
const CONTEXTS = ['filter', 'select'] as const;

type EntityType = (typeof ENTITY_TYPES)[number];
type CatalogContext = (typeof CONTEXTS)[number];
export type Catalog = Record<EntityType, Record<CatalogContext, string[]>>;

/**
 * Names OpenAlex lists among an entity type's valid filter fields but answers with an HTTP 400
 * as a filter, so cataloguing them would advertise keys no call can use. Works
 * `semantic.search` "is not a filter. For semantic search use the search.semantic parameter";
 * every other entry "can't be used as a filter": works `topics_count` and `concepts_count` (works
 * store neither count), `type_crossref` (works no longer carry Crossref's type label), `volume.id`
 * (volume was retired on 14 November 2026 in favor of `parent_works.id`), and the keys whose field
 * is empty on every work — `apc_list.provenance`, `apc_paid.provenance`, `datasets`,
 * `fulltext_origin`, `has_embeddings`, and the five `institution_assertions` keys; authors `scopus`
 * (authors carry no Scopus IDs), sources `is_in_jstage` and `is_in_jstage_since_year` (OpenAlex
 * doesn't record which sources are in J-STAGE), and institutions' three concept keys (institutions
 * no longer carry concepts).
 *
 * `--check` cannot find the next one: OpenAlex keeps these names in its valid-field list, and only
 * a request that filters by the key is refused. `--check-filters` sends that request for every key.
 */
const UNUSABLE_FILTER_FIELDS: Partial<Record<EntityType, ReadonlySet<string>>> = {
  works: new Set([
    'apc_list.provenance',
    'apc_paid.provenance',
    'concepts_count',
    'datasets',
    'fulltext_origin',
    'has_embeddings',
    'institution_assertions.country_code',
    'institution_assertions.id',
    'institution_assertions.lineage',
    'institution_assertions.ror',
    'institution_assertions.type',
    'semantic.search',
    'topics_count',
    'type_crossref',
    'volume.id',
  ]),
  authors: new Set(['scopus']),
  sources: new Set(['is_in_jstage', 'is_in_jstage_since_year']),
  institutions: new Set(['concept.id', 'concepts.id', 'x_concepts.id']),
};

function messageOf(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  return typeof parsed === 'object' &&
    parsed !== null &&
    'message' in parsed &&
    typeof parsed.message === 'string'
    ? parsed.message
    : undefined;
}

/**
 * The comma-separated valid-field list from an OpenAlex 400 body ("… Valid fields are underscore
 * or hyphenated versions of: a, b, c." for a filter, "… Valid fields: a, b, c." for a select).
 * Throws when the body holds no such list, rather than reading it as an empty one.
 */
export function parseValidFields(body: string, label: string): string[] {
  const message = messageOf(body) ?? '';
  const labelAt = message.indexOf('Valid fields');
  const listAt = labelAt < 0 ? -1 : message.indexOf(':', labelAt);
  const fields =
    listAt < 0
      ? []
      : message
          .slice(listAt + 1)
          .trim()
          .replace(/\.$/, '')
          .split(',')
          .map((field) => field.trim())
          .filter(Boolean);
  if (fields.length === 0) {
    throw new Error(
      `${label}: the HTTP 400 body carries no valid-field list (${JSON.stringify(body.slice(0, 200))}).`,
    );
  }
  return fields;
}

/** One entity type's filter or select list as OpenAlex reports it, the filter keys it refuses included. */
async function fetchListedFields(
  entityType: EntityType,
  context: CatalogContext,
): Promise<string[]> {
  const label = `${entityType}/${context}`;
  const url =
    context === 'filter'
      ? `${BASE_URL}/${entityType}?filter=_generate_catalog_bogus_field:x`
      : `${BASE_URL}/${entityType}?select=_generate_catalog_bogus_field`;

  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.text();
  if (response.status !== 400) {
    throw new Error(
      `${label}: expected an HTTP 400 carrying the valid-field list, got HTTP ${response.status}. Nothing was written; rerun once OpenAlex answers normally.`,
    );
  }

  return parseValidFields(body, label);
}

async function fetchFields(entityType: EntityType, context: CatalogContext): Promise<string[]> {
  const unusable = context === 'filter' ? UNUSABLE_FILTER_FIELDS[entityType] : undefined;
  const fields = await fetchListedFields(entityType, context);
  return fields.filter((field) => !unusable?.has(field));
}

/**
 * Every entity type's filter and select lists as OpenAlex reports them now. Entity types are
 * fetched one after another, two requests at a time, to stay clear of OpenAlex's burst throttle.
 */
export async function fetchCatalog(): Promise<Catalog> {
  const catalog: Partial<Catalog> = {};
  for (const entityType of ENTITY_TYPES) {
    const [filter, select] = await Promise.all([
      fetchFields(entityType, 'filter'),
      fetchFields(entityType, 'select'),
    ]);
    catalog[entityType] = { filter, select };
  }
  return catalog as Catalog;
}

/** One line per name `upstream` adds to or drops from `committed`, grouped by entity type and context. */
export function diffCatalog(committed: Catalog, upstream: Catalog): string[] {
  const lines: string[] = [];
  for (const entityType of ENTITY_TYPES) {
    for (const context of CONTEXTS) {
      const before = new Set(committed[entityType][context]);
      const after = new Set(upstream[entityType][context]);
      const missing = [...after].filter((field) => !before.has(field));
      const extra = [...before].filter((field) => !after.has(field));
      if (missing.length === 0 && extra.length === 0) continue;
      lines.push(`${entityType}/${context}: ${missing.length} missing, ${extra.length} extra`);
      for (const field of missing) lines.push(`  missing  ${field}`);
      for (const field of extra) lines.push(`  extra    ${field}`);
    }
  }
  return lines;
}

/** How OpenAlex answered a request filtering by one key. */
type KeyAnswer = 'refused' | 'unchecked' | 'unrecognized' | 'usable';

/** OpenAlex's refusal of a key, which it sends whatever the value. */
const KEY_REFUSAL = / can't be used as a filter| is not a filter\b/;

/**
 * OpenAlex's refusals of a value, which it sends only for a key it filters by: each opens with
 * `Value for <key>` or with the `1` `askKey()` sends (`'1' is not a country code`), or asks for a
 * longer search term.
 */
const VALUE_REFUSAL = /^Value for |^'?1'? is not an? |^Enter more than \d+ characters/;

/**
 * Read OpenAlex's answer to a request filtering by one key. `unchecked` is an HTTP 403 for a filter
 * that needs a paid plan, which says nothing of whether the key works. Any other answer is
 * `unrecognized`: an HTTP 400 worded like neither kind of refusal, or a server error the key or its
 * value sets off. Throws on an HTTP 429, which every later key would get too.
 */
export function readKeyAnswer(status: number, body: string, label: string): KeyAnswer {
  const message = messageOf(body) ?? '';
  if (status === 200) return 'usable';
  if (status === 403 && message.includes(' plans')) return 'unchecked';
  if (status === 400 && KEY_REFUSAL.test(message)) return 'refused';
  if (status === 400 && VALUE_REFUSAL.test(message)) return 'usable';
  if (status === 429) {
    throw new Error(
      `${label}: HTTP 429, so this key and the ones after it went unchecked (${message}).`,
    );
  }
  return 'unrecognized';
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Filter `entityType` by `key` for the value `1`, and return the answer with the status and message
 * behind it. A number or text key matches or misses `1` at HTTP 200; a key that reads a date, a
 * boolean, or an ID refuses it, unbilled. A letter would do for most keys, but funders
 * `ids.crossref` answers one with an HTTP 500.
 */
async function askKey(entityType: EntityType, key: string): Promise<[KeyAnswer, detail: string]> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${BASE_URL}/${entityType}?filter=${key}:1&per_page=1&select=id`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.text();
    const transient = response.status === 429 || response.status >= 500;
    if (!transient || attempt === KEY_CHECK_ATTEMPTS) {
      return [
        readKeyAnswer(response.status, body, `${entityType}/filter ${key}`),
        `HTTP ${response.status} ${messageOf(body) ?? body}`,
      ];
    }
    await pause(KEY_CHECK_RETRY_MS);
  }
}

/** What filtering by every listed key showed, each entry an `<entity type>/<key>` line. */
interface KeyReport {
  checked: number;
  /** Catalogued keys OpenAlex won't filter by: each belongs in `UNUSABLE_FILTER_FIELDS`. */
  refused: string[];
  /** Keys in `UNUSABLE_FILTER_FIELDS` that OpenAlex filters by again. */
  restored: string[];
  /** Keys only a paid plan can filter by. */
  unchecked: string[];
  /** Keys whose answer read as neither, each with that answer. */
  unrecognized: string[];
}

/** Filter by every key OpenAlex lists, one request at a time, and sort the answers. */
export async function checkFilterKeys(): Promise<KeyReport> {
  const report: KeyReport = {
    checked: 0,
    refused: [],
    restored: [],
    unchecked: [],
    unrecognized: [],
  };
  for (const entityType of ENTITY_TYPES) {
    const unusable = UNUSABLE_FILTER_FIELDS[entityType];
    for (const key of await fetchListedFields(entityType, 'filter')) {
      const [answer, detail] = await askKey(entityType, key);
      const line = `${entityType}/${key}`;
      report.checked++;
      if (answer === 'unrecognized') report.unrecognized.push(`${line}: ${detail}`);
      else if (answer === 'unchecked') report.unchecked.push(line);
      else if (answer === 'refused' && !unusable?.has(key)) report.refused.push(line);
      else if (answer === 'usable' && unusable?.has(key)) report.restored.push(line);
      await pause(KEY_CHECK_PAUSE_MS);
    }
  }
  return report;
}

async function runFilterCheck(): Promise<void> {
  console.log('Filtering by every key OpenAlex lists (several minutes)...\n');
  const { checked, ...groups } = await checkFilterKeys();
  for (const [name, lines] of Object.entries(groups)) {
    console.log(`${name}: ${lines.length}`);
    for (const line of lines) console.log(`  ${line}`);
  }
  console.log(`\n${checked} filter keys sent.`);
  if (groups.refused.length + groups.restored.length + groups.unrecognized.length > 0) {
    console.error(
      '\nUpdate UNUSABLE_FILTER_FIELDS for each refused or restored key, then run `bun run generate:field-catalog`. An unrecognized answer is neither: rerun after a server error, or add its wording to this script.',
    );
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--check-filters')) return runFilterCheck();

  const checkOnly = process.argv.includes('--check');
  console.log('Fetching the valid-field lists from the OpenAlex live API...\n');

  const upstream = await fetchCatalog();
  const drift = diffCatalog(committedCatalog, upstream);
  console.log(
    drift.length === 0 ? 'The committed field catalog matches OpenAlex.' : drift.join('\n'),
  );

  if (checkOnly) {
    if (drift.length > 0) {
      console.error(
        '\nfield-catalog.json has drifted from OpenAlex: run `bun run generate:field-catalog`.',
      );
      process.exitCode = 1;
    }
    return;
  }

  writeFileSync(CATALOG_PATH, `${JSON.stringify(upstream, null, 2)}\n`, 'utf8');
  console.log(`\nWrote ${CATALOG_PATH}`);
}

if (import.meta.main) await main();
