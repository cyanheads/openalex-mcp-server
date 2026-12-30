/**
 * @fileoverview The valid filter and select fields per entity type.
 * @module services/openalex/field-catalog
 */

import fieldCatalog from './field-catalog.json' with { type: 'json' };
import type { EntityType } from './types.js';

/**
 * The works `select` field the server derives rather than projects: each authorship's author as
 * `{id, display_name, orcid}`, from the `authorships` it requests in its place. Not an upstream
 * field, so it is never forwarded, and neither the default projection nor `*` includes it.
 */
export const AUTHOR_LIST_FIELD = 'author_list';

type FieldCatalog = Record<EntityType, { filter: string[]; select: string[] }>;

/** OpenAlex's own field lists, without the fields this server derives. */
export const UPSTREAM_FIELD_CATALOG: FieldCatalog = fieldCatalog;

/**
 * The field catalog: OpenAlex's valid-field lists as `scripts/generate-field-catalog.ts` writes
 * them to `field-catalog.json`, plus the select fields this server derives itself
 * (`author_list` on works), which no upstream list names and the generator would drop.
 */
const FIELD_CATALOG: FieldCatalog = {
  ...UPSTREAM_FIELD_CATALOG,
  works: {
    ...UPSTREAM_FIELD_CATALOG.works,
    select: [...UPSTREAM_FIELD_CATALOG.works.select, AUTHOR_LIST_FIELD],
  },
};

/**
 * Return the typed field catalog keyed by entity type → context → field list.
 * Only `filter` and `select` arrays are stored. `group_by` resolves to the `filter` key here;
 * the describe-fields handler then prunes the fields group_by cannot target (raw dates,
 * `*.search` operators, `from_*`/`to_*` range modifiers, and a per-type set from a live sweep).
 */
export function getFieldCatalog(): FieldCatalog {
  return FIELD_CATALOG;
}
