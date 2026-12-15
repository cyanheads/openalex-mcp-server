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
 * Run when the OpenAlex field list changes, and `--check` before a release:
 *   bun run generate:field-catalog
 *   bun run generate:field-catalog -- --check
 *
 * @module scripts/generate-field-catalog
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import committedCatalog from '../src/services/openalex/field-catalog.json' with { type: 'json' };

const BASE_URL = 'https://api.openalex.org';
const REQUEST_TIMEOUT_MS = 30_000;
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
 * a request that filters by the key is refused. Every filter key on all nine entity types was last
 * tried on 2026-12-15, except the created and updated date keys, which answer HTTP 403 without a
 * paid plan.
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

async function fetchFields(entityType: EntityType, context: CatalogContext): Promise<string[]> {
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

  const unusable = context === 'filter' ? UNUSABLE_FILTER_FIELDS[entityType] : undefined;
  return parseValidFields(body, label).filter((field) => !unusable?.has(field));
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

async function main(): Promise<void> {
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
